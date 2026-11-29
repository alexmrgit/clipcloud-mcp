// ClipCloud API client for Node.js 18+ (built-in fetch, no dependencies).
// Needs the CLIPCLOUD_API_KEY environment variable. Run this on a server, never in a browser.
import { writeFile } from 'node:fs/promises';

const BASE = process.env.CLIPCLOUD_BASE_URL || 'https://clipcloud.clipai.pro';
const SOFT_ID = undefined; // your soft_id number if you joined the referral program, for example 1742

function headers() {
  const key = process.env.CLIPCLOUD_API_KEY;
  if (!key) throw new Error('CLIPCLOUD_API_KEY is not set');
  return { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function json(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

// Starts a generation and returns its creation_id. Save the id before waiting.
// If this throws a network error, the generation may still have started: do not call it again automatically.
export async function startImage(prompt, styleName = 'HD-HQ', options = {}) {
  const body = { prompt, styleName, ...options };
  if (SOFT_ID !== undefined) body.soft_id = SOFT_ID;
  const res = await fetch(BASE + '/api/creation', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  const data = await json(res);
  if (!res.ok || !data.success || !data.creation_id) {
    throw new Error('ClipCloud ' + res.status + ': ' + (data.message || 'no creation_id in the answer'));
  }
  return data.creation_id;
}

// Price of a request in credits (1 credit = $0.0025). Nothing is generated or charged.
export async function checkCost(styleName = 'HD-HQ', count = 1) {
  const body = { prompt: 'price check', styleName, count, check_cost: true };
  const res = await fetch(BASE + '/api/creation', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  const data = await json(res);
  if (!res.ok || !data.success) throw new Error('ClipCloud ' + res.status + ': ' + (data.message || 'unexpected answer'));
  return data.cost;
}

// Checks the generation every 30 seconds until it is finished.
// Returns { urls, cost, freeCost, censored }. urls can be empty if the content filter blocked everything.
export async function waitForImage(creationId, { intervalMs = 30_000, timeoutMs = 30 * 60_000 } = {}) {
  const giveUpAt = Date.now() + timeoutMs;
  while (Date.now() < giveUpAt) {
    await sleep(intervalMs);
    let res;
    try {
      res = await fetch(BASE + '/api/creation/' + encodeURIComponent(creationId), { headers: headers() });
    } catch {
      continue; // network error: check the same generation again
    }
    if ([429, 502, 503, 504].includes(res.status)) continue; // temporary
    const data = await json(res);
    if (res.ok && data.censored > 0 && !data.success) {
      return { urls: [], cost: data.cost, freeCost: data.free_cost, censored: data.censored }; // all images blocked
    }
    if (!res.ok || !data.success) {
      // 500: unknown id or a server error. Stop and report; do not start a new generation.
      throw new Error('ClipCloud ' + res.status + ': ' + (data.message || 'unexpected answer') + ' (creation_id ' + creationId + ')');
    }
    if (Array.isArray(data.results)) {
      return { urls: data.results, cost: data.cost, freeCost: data.free_cost, censored: data.censored || 0 };
    }
  }
  throw new Error('ClipCloud generation ' + creationId + ' is not ready after ' + Math.round(timeoutMs / 60_000) + ' minutes');
}

// Downloads an image right away (the links are temporary) and saves it as a .webp file.
export async function saveImage(url, path) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Image download failed: ' + res.status + (res.status === 404 ? ' (the link has expired)' : ''));
  await writeFile(path, Buffer.from(await res.arrayBuffer()));
}

// Example:
//   const id = await startImage('A cozy cabin in a snowy forest at dusk, warm light in the windows', 'HD-HQ');
//   const { urls, censored } = await waitForImage(id);
//   if (urls.length) await saveImage(urls[0], 'cabin.webp');
