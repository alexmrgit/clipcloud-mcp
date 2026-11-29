// Runs the code samples in integration/ (JavaScript, Python, PHP) against the local stand-in for the ClipCloud API.
// A language is skipped when its runtime is missing (Python also needs the requests package).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const here = dirname(fileURLToPath(import.meta.url));
const samples = join(here, '..', 'integration');
const PORT = '8798';
const BASE = `http://127.0.0.1:${PORT}`;
const mock = spawn(process.execPath, [join(here, 'mock.cjs')], { env: { ...process.env, MOCK_PORT: PORT }, stdio: 'inherit' });
await new Promise((r) => setTimeout(r, 400));
const tmp = await mkdtemp(join(tmpdir(), 'ccmcp-samples-'));

// Each driver prints one JSON object with the outcome of every scenario.
async function runJs() {
	process.env.CLIPCLOUD_BASE_URL = BASE;
	const cc = await import(pathToFileURL(join(samples, 'clipcloud.mjs')).href);
	const fast = { intervalMs: 20, timeoutMs: 10_000 };
	const out = {};
	const err = async (fn) => fn().then(() => 'no error', (e) => e.message);
	process.env.CLIPCLOUD_API_KEY = 'clip-good';
	out.cost = await cc.checkCost('standard', 2);
	const ok = await cc.waitForImage(await cc.startImage('a cat', 'standard'), fast);
	await cc.saveImage(ok.urls[0], join(tmp, 'js.webp'));
	out.ok = { n: ok.urls.length, cost: ok.cost, file: (await readFile(join(tmp, 'js.webp'))).subarray(0, 4).toString() };
	const blocked = await cc.waitForImage(await cc.startImage('blocked', 'standard'), fast);
	out.blocked = { n: blocked.urls.length, censored: blocked.censored };
	out.flaky = (await cc.waitForImage(await cc.startImage('flaky', 'standard'), fast)).urls.length;
	out.weird = (await cc.waitForImage(await cc.startImage('weird', 'standard'), fast)).urls.length;
	const lostId = await cc.startImage('lost', 'standard');
	out.lost = { id: lostId, error: await err(() => cc.waitForImage(lostId, fast)) };
	out.nobalance = await err(() => cc.startImage('nobalance', 'standard'));
	out.badstyle = await err(() => cc.startImage('a cat', 'nope'));
	process.env.CLIPCLOUD_API_KEY = 'clip-bad';
	out.badkey = await err(() => cc.startImage('a cat', 'standard'));
	return out;
}

function runExternal(cmd, args) {
	const r = spawnSync(cmd, args, { env: { ...process.env, CLIPCLOUD_BASE_URL: BASE, TMP_OUT: tmp, PYTHONDONTWRITEBYTECODE: '1' }, encoding: 'utf8', timeout: 60_000 });
	if (r.status !== 0) throw new Error(`${cmd} failed: ${r.stderr || r.stdout}`);
	return JSON.parse(r.stdout);
}

function check(out) {
	assert.equal(out.cost, 1.4);
	assert.deepEqual(out.ok, { n: 1, cost: 0.2, file: 'RIFF' });
	assert.deepEqual(out.blocked, { n: 0, censored: 1 });
	assert.equal(out.flaky, 1);
	assert.equal(out.weird, 1);
	assert.match(out.lost.error, /500/);
	assert.ok(out.lost.error.includes(out.lost.id), 'the error keeps the creation_id');
	assert.match(out.nobalance, /400.*Not enough/);
	assert.match(out.badstyle, /400.*invalid/);
	assert.match(out.badkey, /401.*Invalid API Key/);
}

const has = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }).status === 0;
const python = process.env.PYTHON || 'python3';
const langs = [
	['JavaScript', () => runJs()],
	['Python', () => runExternal(python, [join(here, 'sample_driver.py'), samples]), () => has(python, ['-c', 'import requests'])],
	['PHP', () => runExternal('php', ['-d', 'error_reporting=-1', '-d', 'display_errors=1', join(here, 'sample_driver.php'), samples]), () => has('php', ['-r', 'exit(function_exists("curl_init") ? 0 : 1);'])],
];

let failed = false;
let ran = 0;
for (const [name, run, available] of langs) {
	if (available && !available()) {
		console.log('skip', name, '(runtime not installed)');
		continue;
	}
	try {
		check(await run());
		ran++;
		console.log('ok  ', name, 'sample');
	} catch (e) {
		failed = true;
		console.log('FAIL', name, 'sample\n     ', e.message);
	}
}
mock.kill();
await rm(tmp, { recursive: true, force: true });
if (process.env.REQUIRE_ALL_SAMPLES && ran !== langs.length) failed = true;
process.exit(failed ? 1 : 0);
