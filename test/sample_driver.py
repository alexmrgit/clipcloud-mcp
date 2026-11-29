# Runs the Python sample through the test scenarios and prints the outcome as JSON (see samples.mjs).
import json
import os
import sys

sys.path.insert(0, sys.argv[1])
import clipcloud as cc  # noqa: E402


def err(fn):
    try:
        fn()
        return "no error"
    except Exception as e:  # noqa: BLE001
        return str(e)


def wait(creation_id):
    return cc.wait_for_image(creation_id, interval=0.02, timeout=10)


out = {}
os.environ["CLIPCLOUD_API_KEY"] = "clip-good"
out["cost"] = cc.check_cost("standard", 2)
ok = wait(cc.start_image("a cat", "standard"))
path = os.path.join(os.environ["TMP_OUT"], "py.webp")
cc.save_image(ok["urls"][0], path)
with open(path, "rb") as f:
    out["ok"] = {"n": len(ok["urls"]), "cost": ok["cost"], "file": f.read(4).decode()}
blocked = wait(cc.start_image("blocked", "standard"))
out["blocked"] = {"n": len(blocked["urls"]), "censored": blocked["censored"]}
out["flaky"] = len(wait(cc.start_image("flaky", "standard"))["urls"])
out["weird"] = len(wait(cc.start_image("weird", "standard"))["urls"])
lost_id = cc.start_image("lost", "standard")
out["lost"] = {"id": lost_id, "error": err(lambda: wait(lost_id))}
out["nobalance"] = err(lambda: cc.start_image("nobalance", "standard"))
out["badstyle"] = err(lambda: cc.start_image("a cat", "nope"))
os.environ["CLIPCLOUD_API_KEY"] = "clip-bad"
out["badkey"] = err(lambda: cc.start_image("a cat", "standard"))
print(json.dumps(out))
