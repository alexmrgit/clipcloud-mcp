# ClipCloud API client for Python 3.8+. Needs: pip install requests
# Reads the CLIPCLOUD_API_KEY environment variable. Run this on a server, never in a browser.
import os
import time
from urllib.parse import quote

import requests

BASE = os.environ.get("CLIPCLOUD_BASE_URL") or "https://clipcloud.clipai.pro"
SOFT_ID = None  # your soft_id number if you joined the referral program, for example 1742


class ClipCloudError(Exception):
    pass


def _headers():
    key = os.environ.get("CLIPCLOUD_API_KEY")
    if not key:
        raise ClipCloudError("CLIPCLOUD_API_KEY is not set")
    return {"Authorization": "Bearer " + key}


def _json(res):
    try:
        return res.json()
    except ValueError:
        return {}


def start_image(prompt, style_name="HD-HQ", **options):
    """Starts a generation and returns its creation_id. Save the id before waiting.
    If this raises a network error, the generation may still have started: do not call it again automatically."""
    body = {"prompt": prompt, "styleName": style_name, **options}
    if SOFT_ID is not None:
        body["soft_id"] = SOFT_ID
    res = requests.post(BASE + "/api/creation", json=body, headers=_headers(), timeout=60)
    data = _json(res)
    if not res.ok or not data.get("success") or not data.get("creation_id"):
        raise ClipCloudError("ClipCloud %s: %s" % (res.status_code, data.get("message") or "no creation_id in the answer"))
    return data["creation_id"]


def check_cost(style_name="HD-HQ", count=1):
    """Price of a request in credits (1 credit = $0.0025). Nothing is generated or charged."""
    body = {"prompt": "price check", "styleName": style_name, "count": count, "check_cost": True}
    res = requests.post(BASE + "/api/creation", json=body, headers=_headers(), timeout=60)
    data = _json(res)
    if not res.ok or not data.get("success"):
        raise ClipCloudError("ClipCloud %s: %s" % (res.status_code, data.get("message") or "unexpected answer"))
    return data["cost"]


def wait_for_image(creation_id, interval=30, timeout=30 * 60):
    """Checks the generation every 30 seconds until it is finished.
    Returns a dict with urls, cost, free_cost and censored. urls can be empty if the content filter blocked everything."""
    give_up_at = time.monotonic() + timeout
    while time.monotonic() < give_up_at:
        time.sleep(interval)
        try:
            res = requests.get(BASE + "/api/creation/" + quote(creation_id, safe=""), headers=_headers(), timeout=60)
        except requests.RequestException:
            continue  # network error: check the same generation again
        if res.status_code in (429, 502, 503, 504):
            continue  # temporary
        data = _json(res)
        if res.ok and not data.get("success") and (data.get("censored") or 0) > 0:
            return {"urls": [], "cost": data.get("cost"), "free_cost": data.get("free_cost"), "censored": data["censored"]}  # all images blocked
        if not res.ok or not data.get("success"):
            # 500: unknown id or a server error. Stop and report; do not start a new generation.
            raise ClipCloudError("ClipCloud %s: %s (creation_id %s)" % (res.status_code, data.get("message") or "unexpected answer", creation_id))
        if isinstance(data.get("results"), list):
            return {
                "urls": data["results"],
                "cost": data.get("cost"),
                "free_cost": data.get("free_cost"),
                "censored": data.get("censored") or 0,
            }
    raise ClipCloudError("ClipCloud generation %s is not ready after %d minutes" % (creation_id, timeout // 60))


def save_image(url, path):
    """Downloads an image right away (the links are temporary) and saves it as a .webp file."""
    res = requests.get(url, timeout=120)
    if not res.ok:
        raise ClipCloudError("Image download failed: %s%s" % (res.status_code, " (the link has expired)" if res.status_code == 404 else ""))
    with open(path, "wb") as f:
        f.write(res.content)


# Example:
#   creation_id = start_image("A cozy cabin in a snowy forest at dusk, warm light in the windows", "HD-HQ")
#   result = wait_for_image(creation_id)
#   if result["urls"]:
#       save_image(result["urls"][0], "cabin.webp")
