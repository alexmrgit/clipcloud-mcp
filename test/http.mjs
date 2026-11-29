// End-to-end test of the remote server (dist/http.js): MCP clients talk to it over HTTP, and it talks to a local stand-in for the ClipCloud API.
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const here = dirname(fileURLToPath(import.meta.url));
const MOCK = '8793';
const children = [];
const logs = [];

function start(script, env) {
	const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
	child.stdout.on('data', (d) => logs.push(String(d)));
	child.stderr.on('data', (d) => logs.push(String(d)));
	children.push(child);
	return child;
}
start(join(here, 'mock.cjs'), { MOCK_PORT: MOCK, MOCK_POLLS: '2' });
function remote(port, env = {}) {
	start(join(here, '..', 'dist', 'http.js'), { PORT: String(port), HOST: '127.0.0.1', CLIPCLOUD_BASE_URL: `http://127.0.0.1:${MOCK}`, CLIPCLOUD_POLL_SECONDS: '1', ...env });
	return `http://127.0.0.1:${port}/mcp`;
}
const MAIN = remote(8794);
const STRICT = remote(8795, { RATE_BURST: '4', RATE_PER_SECOND: '0.001' });
const ONE = remote(8792, { MAX_ACTIVE_PER_KEY: '1' });
// Wait until the stand-in and every server answer (slow CI machines take a while to start them).
async function ready(url) {
	for (let i = 0; i < 150; i++) {
		try {
			await fetch(url, { method: 'OPTIONS' });
			return;
		} catch {
			await new Promise((r) => setTimeout(r, 100));
		}
	}
	throw new Error(`${url} did not start`);
}
for (const url of [`http://127.0.0.1:${MOCK}/images/x`, MAIN, STRICT, ONE]) await ready(url);

async function connect(url, { key, query } = {}) {
	const u = new URL(url);
	if (query) u.searchParams.set('apikey', query);
	const client = new Client({ name: 'test', version: '1.0.0' });
	await client.connect(new StreamableHTTPClientTransport(u, { requestInit: key ? { headers: { Authorization: `Bearer ${key}` } } : {} }));
	return client;
}
const text = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const raw = (url, init = {}) => fetch(url, init);
const post = (url, body, headers = {}) =>
	raw(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers }, body });

let passed = 0;
async function t(name, fn) {
	try {
		await fn();
		passed++;
		console.log('ok  ', name);
	} catch (e) {
		console.log('FAIL', name, '\n     ', e.message);
		process.exitCode = 1;
	}
}

await t('without a key: tools, prompts and instructions work; tools that need the key explain how to add it', async () => {
	const c = await connect(MAIN);
	const { tools } = await c.listTools();
	assert.equal(tools.length, 6);
	const gen = tools.find((x) => x.name === 'generate_image');
	assert.deepEqual(Object.keys(gen.inputSchema.properties).sort(), ['count', 'negative_prompt', 'prompt', 'return_images', 'style', 'wait_seconds']);
	assert.equal(gen.inputSchema.properties.wait_seconds.maximum, 120);
	assert.ok(!('save_dir' in tools.find((x) => x.name === 'get_image').inputSchema.properties));
	const ins = c.getInstructions();
	assert.match(ins, /cannot save files/);
	assert.doesNotMatch(ins, /save_dir/);
	assert.match(ins, /started with this API key/);
	const { prompts } = await c.listPrompts();
	assert.equal(prompts.length, 3);
	assert.ok(!prompts.find((p) => p.name === 'image').arguments.some((a) => a.name === 'save_to'));
	const r = await c.callTool({ name: 'get_balance', arguments: {} });
	assert.ok(r.isError);
	assert.match(text(r), /No ClipCloud API key was sent[\s\S]*https:\/\/clipcloud\.cliplabs\.top\/mcp\?apikey=clip-/);
	const guide = await c.callTool({ name: 'get_integration_guide', arguments: { language: 'curl' } });
	assert.ok(!guide.isError);
	await c.close();
});
await t('a key that does not look like a key is refused before calling the API', async () => {
	const c = await connect(MAIN, { key: 'abc def' });
	const r = await c.callTool({ name: 'get_balance', arguments: {} });
	assert.match(text(r), /does not look right/);
	await c.close();
});
await t('key in the Authorization header', async () => {
	const c = await connect(MAIN, { key: 'clip-good' });
	const r = await c.callTool({ name: 'get_balance', arguments: {} });
	assert.ok(!r.isError, text(r));
	assert.equal(r.structuredContent.balance_credits, 431.9);
	await c.close();
});
await t('key in ?apikey= (for apps that cannot send headers)', async () => {
	const c = await connect(MAIN, { query: 'clip-good' });
	const r = await c.callTool({ name: 'estimate_cost', arguments: { style: 'standard', count: 2 } });
	assert.ok(!r.isError, text(r));
	assert.equal(r.structuredContent.cost_credits, 1.4);
	await c.close();
});
await t('a wrong key gets the API answer', async () => {
	const c = await connect(MAIN, { key: 'clip-bad' });
	const r = await c.callTool({ name: 'get_balance', arguments: {} });
	assert.ok(r.isError);
	assert.match(text(r), /Invalid API Key/);
	assert.match(text(r), /apikey= in the server address/);
	await c.close();
});
await t('generate, then get_image without an id in a new connection finds it by key; other keys do not', async () => {
	const tmp = await mkdtemp(join(tmpdir(), 'ccmcp-remote-'));
	const a = await connect(MAIN, { key: 'clip-good' });
	const r = await a.callTool({ name: 'generate_image', arguments: { prompt: 'a remote cat', style: 'standard', wait_seconds: 0, save_dir: tmp, file_name: 'x' } });
	assert.equal(r.structuredContent.status, 'running', text(r));
	await a.close();
	const b = await connect(MAIN, { query: 'clip-good' });
	const g = await b.callTool({ name: 'get_image', arguments: { wait_seconds: 20, save_dir: tmp } });
	assert.equal(g.structuredContent.status, 'done', text(g));
	assert.equal(g.structuredContent.prompt, 'a remote cat');
	assert.equal(g.structuredContent.images[0].saved_path, undefined);
	assert.match(text(g), /Give them to the user/);
	assert.equal(g.content.filter((c) => c.type === 'image').length, 1, 'preview image');
	assert.deepEqual(await readdir(tmp), [], 'the remote server never writes files');
	await b.close();
	const other = await connect(MAIN, { key: 'clip-other' });
	const o = await other.callTool({ name: 'get_image', arguments: { wait_seconds: 0 } });
	assert.match(text(o), /No generation was started with this API key recently/);
	await other.close();
	await rm(tmp, { recursive: true, force: true });
});
await t('progress notifications arrive over HTTP', async () => {
	const c = await connect(MAIN, { key: 'clip-good' });
	const seen = [];
	const r = await c.callTool({ name: 'generate_image', arguments: { prompt: 'a dog', style: 'standard', wait_seconds: 20, return_images: false } }, undefined, {
		onprogress: (p) => seen.push(p.progress),
	});
	assert.equal(r.structuredContent.status, 'done', text(r));
	assert.ok(seen.length >= 1, 'got progress');
	await c.close();
});
await t('HTTP edges: OPTIONS, GET, other paths, content type, bad JSON, large body', async () => {
	const o = await raw(MAIN, { method: 'OPTIONS' });
	assert.equal(o.status, 204);
	assert.equal(o.headers.get('access-control-allow-origin'), '*');
	assert.match(o.headers.get('access-control-allow-headers'), /Authorization/);
	assert.equal((await raw(MAIN)).status, 405);
	assert.equal((await raw(MAIN, { method: 'DELETE' })).status, 405);
	assert.equal((await raw(MAIN.replace('/mcp', '/other'))).status, 404);
	assert.equal((await raw(MAIN.replace('/mcp', '/mcp/x'), { method: 'POST' })).status, 404);
	assert.equal((await post(MAIN, '{}', { 'Content-Type': 'text/plain' })).status, 415);
	assert.equal((await post(MAIN, '{not json')).status, 400);
	assert.equal((await post(MAIN, JSON.stringify({ x: 'a'.repeat(300 * 1024) }))).status, 413);
});
await t('rate limit per client address', async () => {
	const statuses = [];
	for (let i = 0; i < 6; i++) statuses.push((await post(STRICT, '{"jsonrpc":"2.0","id":1,"method":"ping"}', { 'X-Real-IP': '203.0.113.7' })).status);
	assert.deepEqual(statuses.slice(0, 4).every((s) => s !== 429), true, statuses.join(','));
	assert.equal(statuses[5], 429);
	const other = await post(STRICT, '{"jsonrpc":"2.0","id":1,"method":"ping"}', { 'X-Real-IP': '203.0.113.8' });
	assert.notEqual(other.status, 429, 'other addresses are not affected');
});
await t('one key cannot hold more than its share; notifications pass; the slot frees when the call ends', async () => {
	const a = await connect(ONE, { key: 'clip-good' });
	const long = a.callTool({ name: 'generate_image', arguments: { prompt: 'slow one', style: 'standard', wait_seconds: 15, return_images: false } });
	await new Promise((r) => setTimeout(r, 300));
	const b = await connect(ONE, { key: 'clip-good' }).catch((e) => e);
	assert.ok(b instanceof Error && /429|Too many/.test(b.message), `second request at the same time is refused: ${b?.message ?? 'connected'}`);
	const cancel = await post(ONE, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }), { Authorization: 'Bearer clip-good' });
	assert.notEqual(cancel.status, 429, 'a notification is not refused');
	const r = await long;
	assert.equal(r.structuredContent.status, 'running');
	const c = await connect(ONE, { key: 'clip-good' });
	assert.ok(!(await c.callTool({ name: 'get_balance', arguments: {} })).isError, 'the slot is free again');
	await c.close();
	await a.close();
});
await t('a call that waits longer than 30 seconds is not cut off', async () => {
	const c = await connect(MAIN, { key: 'clip-good' });
	const r = await c.callTool({ name: 'generate_image', arguments: { prompt: 'slow but patient', style: 'standard', wait_seconds: 60, return_images: false } }, undefined, { timeout: 120000 });
	assert.ok(!r.isError, text(r));
	assert.equal(r.structuredContent.status, 'done', 'finished after about 40 s');
	await c.close();
});
await t('logs contain no keys and no prompts', async () => {
	const all = logs.join('');
	assert.match(all, /tools\/call get_balance 200/);
	for (const secret of ['clip-good', 'clip-bad', 'clip-other', 'a remote cat']) assert.ok(!all.includes(secret), secret);
});

for (const c of children) c.kill();
console.log(`${passed} passed`);
