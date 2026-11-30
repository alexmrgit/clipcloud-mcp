// End-to-end test: an MCP client starts the server (stdio) against a local stand-in for the ClipCloud API.
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = '8799';
const mock = spawn(process.execPath, [join(here, 'mock.cjs')], { env: { ...process.env, MOCK_PORT: PORT }, stdio: 'inherit' });
await new Promise((r) => setTimeout(r, 400));

async function connect(key, extraEnv = {}, roots) {
	const client = new Client({ name: 'test', version: '1.0.0' }, roots ? { capabilities: { roots: {} } } : undefined);
	if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map((p) => ({ uri: pathToFileURL(p).href })) }));
	const env = { ...process.env, CLIPCLOUD_BASE_URL: `http://127.0.0.1:${PORT}`, CLIPCLOUD_POLL_SECONDS: '1', ...extraEnv };
	delete env.CLIPCLOUD_SAVE_DIR;
	delete env.CLAUDE_PROJECT_DIR;
	Object.assign(env, extraEnv);
	if (key === undefined) delete env.CLIPCLOUD_API_KEY;
	else env.CLIPCLOUD_API_KEY = key;
	await client.connect(
		new StdioClientTransport({ command: process.execPath, args: [join(here, '..', 'dist', 'index.js')], env, stderr: 'ignore' }),
	);
	return client;
}
const text = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const images = (r) => r.content.filter((c) => c.type === 'image');
const gen = (client, args) => client.callTool({ name: 'generate_image', arguments: { style: 'standard', wait_seconds: 20, return_images: false, ...args } });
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

const good = await connect('clip-good');
const tmp = await mkdtemp(join(tmpdir(), 'ccmcp-'));

await t('server info and instructions', async () => {
	const info = good.getServerVersion();
	assert.equal(info.name, 'clipcloud');
	assert.match(info.icons[0].src, /^https:\/\/clipcloud\.cliplabs\.top\/.+\.png$/);
	assert.equal(info.websiteUrl, 'https://clipcloud.cliplabs.top/');
	const ins = good.getInstructions();
	assert.match(ins, /Never call generate_image again/);
	assert.match(ins, /call get_image without it/);
	assert.match(ins, /get_integration_guide/);
	assert.match(ins, /show as \u{1F5BC}\uFE0F \(1 credit = \$0\.0025/u);
	assert.match(ins, /where or how to make pictures/);
	assert.match(ins, /instead of drawing it with code, SVG or ASCII art/);
	assert.equal(info.title, 'ClipCloud AI Images');
	assert.doesNotMatch(ins, /saved automatically/);
});
await t('lists 6 tools with titles, descriptions and annotations', async () => {
	const { tools } = await good.listTools();
	assert.deepEqual(tools.map((x) => x.name).sort(), ['estimate_cost', 'generate_image', 'get_balance', 'get_image', 'get_integration_guide', 'list_styles']);
	for (const x of tools) {
		assert.ok(x.title && x.description && x.annotations, x.name);
		for (const [k, v] of Object.entries(x.inputSchema.properties ?? {})) assert.ok(v.description, `${x.name}.${k} has no description`);
	}
	const g = tools.find((x) => x.name === 'generate_image');
	assert.deepEqual(g.inputSchema.required, ['prompt']);
	assert.equal(g.inputSchema.properties.style.default, 'HD-HQ');
	assert.equal(g.inputSchema.properties.wait_seconds.default, 45);
	assert.equal(tools.find((x) => x.name === 'get_image').inputSchema.required, undefined);
});
await t('get_image before any generation explains what to pass', async () => {
	const r = await good.callTool({ name: 'get_image', arguments: { wait_seconds: 0 } });
	assert.ok(r.isError);
	assert.match(text(r), /No generation was started/);
});
await t('balance', async () => {
	const r = await good.callTool({ name: 'get_balance', arguments: {} });
	assert.ok(!r.isError);
	assert.match(text(r), /431\.9 credits \(\$1\.08\)/);
	assert.match(text(r), /Free images left today: 25 of 25/);
	assert.deepEqual(r.structuredContent, { balance_credits: 431.9, balance_usd: 1.0798, free_images_left: 25 });
	const { agent } = await (await fetch(`http://127.0.0.1:${PORT}/__agent`)).json();
	assert.match(agent, /^clipcloud-mcp\/\d+\.\d+\.\d+$/, 'User-Agent with the version');
});
await t('prompts: image, cover, integrate', async () => {
	const { prompts } = await good.listPrompts();
	assert.deepEqual(prompts.map((p) => p.name).sort(), ['cover', 'image', 'integrate']);
	for (const p of prompts) assert.ok(p.title && p.description, p.name);
	const img = await good.getPrompt({ name: 'image', arguments: { description: 'a red fox', save_to: '~/Pictures' } });
	assert.match(img.messages[0].content.text, /a red fox[\s\S]*Pick the style[\s\S]*generate_image[\s\S]*Save it to ~\/Pictures\./);
	const cover = await good.getPrompt({ name: 'cover', arguments: { topic: 'Winter hiking' } });
	assert.match(cover.messages[0].content.text, /Winter hiking[\s\S]*FullHD-HQ-h/);
	assert.doesNotMatch(cover.messages[0].content.text, /Save it to/);
	const integ = await good.getPrompt({ name: 'integrate', arguments: {} });
	assert.match(integ.messages[0].content.text, /get_integration_guide/);
});
await t('styles', async () => {
	const r = await good.callTool({ name: 'list_styles', arguments: {} });
	assert.match(text(r), /2 styles/);
	assert.match(text(r), /lowquality: 512x512, draft/);
	assert.ok(text(r).indexOf('lowquality') < text(r).indexOf('standard:'), 'sorted');
	assert.equal(r.structuredContent.styles[0].name, 'lowquality');
	assert.equal(r.structuredContent.styles[0].width, 512);
	assert.match(r.structuredContent.styles[0].note, /draft/);
});
await t('estimate cost', async () => {
	const r = await good.callTool({ name: 'estimate_cost', arguments: { style: 'standard', count: 3 } });
	assert.ok(!r.isError, text(r));
	assert.match(text(r), /3 images in standard: about 2\.1 credits/);
	assert.deepEqual(r.structuredContent, { style: 'standard', count: 3, cost_credits: 2.1, cost_usd: 0.0053 });
});
await t('generate waits, returns link, cost and inline image', async () => {
	const r = await gen(good, { prompt: ' a cat ', return_images: true });
	assert.ok(!r.isError, text(r));
	assert.match(text(r), /^Done: 1 image\. creation_id: /);
	assert.match(text(r), /Prompt: a cat\n/);
	assert.match(text(r), /1\. http:\/\/127/);
	assert.match(text(r), /Cost: 0\.2 credits/);
	assert.equal(r.structuredContent.status, 'done');
	assert.equal(r.structuredContent.prompt, 'a cat');
	assert.equal(r.structuredContent.cost_credits, 0.2);
	assert.equal(r.structuredContent.cost_usd, 0.0005);
	assert.match(r.structuredContent.images[0].url, /^http:\/\/127/);
	assert.equal(r.structuredContent.images[0].saved_path, undefined);
	assert.equal(images(r).length, 1);
	assert.equal(images(r)[0].mimeType, 'image/webp');
});
await t('progress notifications are sent and increase', async () => {
	const ticks = [];
	await good.callTool(
		{ name: 'generate_image', arguments: { prompt: 'a dog', style: 'standard', wait_seconds: 20, return_images: false } },
		undefined,
		{ onprogress: (p) => ticks.push(p.progress) },
	);
	assert.ok(ticks.length >= 1, 'no progress');
	for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i] > ticks[i - 1], 'not increasing');
});
await t('wait 0: still generating; get_image (by id) finishes and saves with a file name', async () => {
	const r = await gen(good, { prompt: 'two birds', style: 'lowquality', count: 2, wait_seconds: 0 });
	assert.ok(!r.isError);
	assert.match(text(r), /Still generating\. creation_id: \S+/);
	assert.match(text(r), /Do not call generate_image again/);
	const id = text(r).match(/creation_id: (\S+)/)[1];
	assert.deepEqual(r.structuredContent.images, []);
	assert.equal(r.structuredContent.status, 'running');
	assert.equal(r.structuredContent.creation_id, id);
	assert.match(r.structuredContent.next_step, /get_image/);
	const g = await good.callTool({ name: 'get_image', arguments: { creation_id: id, wait_seconds: 20, return_images: false, save_dir: tmp, file_name: 'birds.png' } });
	assert.match(text(g), /Done: 2 images/);
	assert.match(text(g), /Prompt: two birds/);
	assert.deepEqual((await readdir(tmp)).sort(), ['birds-1.webp', 'birds-2.webp']);
	assert.deepEqual(g.structuredContent.images.map((i) => i.saved_path), [join(tmp, 'birds-1.webp'), join(tmp, 'birds-2.webp')]);
	const again = await good.callTool({ name: 'get_image', arguments: { creation_id: id, wait_seconds: 0, return_images: false, save_dir: tmp, file_name: 'birds' } });
	assert.match(text(again), /saved: .*birds-1\.webp/);
	assert.equal((await readdir(tmp)).length, 2, 'saved twice');
});
await t('get_image without creation_id takes the latest generation', async () => {
	await gen(good, { prompt: 'a lamp', wait_seconds: 0 });
	const r = await good.callTool({ name: 'get_image', arguments: { wait_seconds: 20, return_images: false } });
	assert.match(text(r), /Done: 1 image/);
	assert.match(text(r), /Prompt: a lamp/);
});
await t('temporary 503 and an unexpected answer while waiting do not end the wait', async () => {
	for (const prompt of ['flaky one', 'weird one']) {
		const r = await gen(good, { prompt });
		assert.ok(!r.isError, text(r));
		assert.match(text(r), /Done: 1 image/, prompt);
	}
});
await t('error after start keeps the creation_id and says not to regenerate', async () => {
	const r = await gen(good, { prompt: 'lost one' });
	assert.ok(r.isError);
	assert.match(text(r), /The generation was started: creation_id \S+/);
	assert.match(text(r), /Do not call generate_image again/);
});
await t('ambiguous answer to the start request warns it may have started', async () => {
	const r = await gen(good, { prompt: 'post502' });
	assert.ok(r.isError);
	assert.match(text(r), /may or may not have started/);
	assert.match(text(r), /Do not repeat/);
});
await t('bad save_dir keeps the links', async () => {
	// a folder inside a regular file cannot be created on any system
	const file = join(tmp, 'not-a-folder.txt');
	await writeFile(file, 'x');
	const r = await gen(good, { prompt: 'a tree', save_dir: join(file, 'nope') });
	assert.ok(!r.isError);
	assert.match(text(r), /Could not save to the folder/);
	assert.match(text(r), /1\. http/);
});
await t('relative save_dir without a workspace asks for an absolute path', async () => {
	const r = await gen(good, { prompt: 'a cup', save_dir: 'images' });
	assert.match(text(r), /is relative and the workspace folder is unknown/);
	assert.match(text(r), /1\. http/);
});
await t('relative save_dir uses CLAUDE_PROJECT_DIR when the client shares no roots', async () => {
	const project = await mkdtemp(join(tmpdir(), 'ccmcp-proj-'));
	const c = await connect('clip-good', { CLAUDE_PROJECT_DIR: project });
	try {
		const r = await gen(c, { prompt: 'a cup', save_dir: 'images', file_name: 'cup' });
		assert.ok(!r.isError);
		assert.deepEqual(await readdir(join(project, 'images')), ['cup.webp']);
	} finally {
		await c.close();
		await rm(project, { recursive: true, force: true });
	}
});
await t('integration guide: rules, styles and the code for the language', async () => {
	const guide = async (language) => text(await good.callTool({ name: 'get_integration_guide', arguments: language ? { language } : {} }));
	const py = await guide('python');
	for (const must of [/Authorization: Bearer/, /every 30 seconds/, /do not send the POST again/i, /soft_id/, /CORS/, /- HD-HQ: /, /- HQ-1024-1920-v: /, /def wait_for_image/]) {
		assert.match(py, must);
	}
	assert.doesNotMatch(py, /\{\{STYLES\}\}/);
	assert.doesNotMatch(py, /startImage|clipcloud_start_image/);
	assert.match(await guide('php'), /function clipcloud_wait_for_image/);
	assert.match(await guide('typescript'), /export async function waitForImage[\s\S]*add types/);
	const other = await guide();
	assert.match(other, /curl -s https/);
	assert.match(other, /export async function startImage/);
});
await t('bad style points to list_styles (generate and estimate)', async () => {
	for (const name of ['generate_image', 'estimate_cost']) {
		const r = await good.callTool({ name, arguments: { prompt: 'x', style: 'nope' } });
		assert.ok(r.isError, name);
		assert.match(text(r), /list_styles/);
	}
});
await t('empty prompt is rejected before calling the API', async () => {
	const r = await good
		.callTool({ name: 'generate_image', arguments: { prompt: '   ', style: 'standard' } })
		.catch((e) => ({ isError: true, content: [{ type: 'text', text: e.message }] }));
	assert.ok(r.isError);
});
await t('no balance says how to top up and not to retry', async () => {
	const r = await gen(good, { prompt: 'nobalance' });
	assert.ok(r.isError);
	assert.match(text(r), /Not enough balance/);
	assert.match(text(r), /clipcloudbot/);
	assert.match(text(r), /Do not retry/);
});
await t('blocked by the filter', async () => {
	const r = await gen(good, { prompt: 'blocked' });
	assert.ok(r.isError);
	assert.match(text(r), /content filter/);
	assert.match(text(r), /ask the user/);
});
await t('partly blocked notes it', async () => {
	const r = await gen(good, { prompt: 'partly', count: 3 });
	assert.match(text(r), /Done: 2 images/);
	assert.match(text(r), /1 more image\(s\) were blocked/);
});
await t('unknown id says do not regenerate', async () => {
	const r = await good.callTool({ name: 'get_image', arguments: { creation_id: '99999999-abcd-ef12-3456-7890abcdef12', wait_seconds: 0 } });
	assert.ok(r.isError);
	assert.match(text(r), /Do not start a new generation/);
});
await t('malformed id', async () => {
	const r = await good.callTool({ name: 'get_image', arguments: { creation_id: 'abc', wait_seconds: 0 } });
	assert.ok(r.isError);
	assert.match(text(r), /not valid/);
	assert.match(text(r), /exactly as generate_image returned it/);
});
await good.close();

const workspace = await mkdtemp(join(tmpdir(), 'ccmcp-ws-'));
const withRoots = await connect('clip-good', {}, [workspace]);
await t('relative save_dir goes into the client workspace (MCP roots)', async () => {
	const r = await gen(withRoots, { prompt: 'a chair', save_dir: 'images', file_name: 'chair' });
	assert.match(text(r), /saved: .*images.chair\.webp/);
	assert.deepEqual(await readdir(join(workspace, 'images')), ['chair.webp']);
});
await withRoots.close();
await rm(workspace, { recursive: true, force: true });

const bad = await connect('clip-bad');
await t('wrong key explains what to do', async () => {
	const r = await bad.callTool({ name: 'get_balance', arguments: {} });
	assert.ok(r.isError);
	assert.match(text(r), /Invalid API Key/);
	assert.match(text(r), /CLIPCLOUD_API_KEY/);
});
await bad.close();

const insecure = await connect('clip-good', { CLIPCLOUD_BASE_URL: 'http://example.com' });
await t('plain http base URL is refused (the key would travel unencrypted)', async () => {
	const r = await insecure.callTool({ name: 'get_balance', arguments: {} });
	assert.ok(r.isError);
	assert.match(text(r), /must be an https/);
});
await insecure.close();

const none = await connect(undefined);
await t('missing key explains where to get one', async () => {
	const { tools } = await none.listTools();
	assert.equal(tools.length, 6);
	const r = await none.callTool({ name: 'list_styles', arguments: {} });
	assert.ok(r.isError);
	assert.match(text(r), /CLIPCLOUD_API_KEY is not set/);
	assert.match(text(r), /panel/);
	const guide = await none.callTool({ name: 'get_integration_guide', arguments: { language: 'curl' } });
	assert.ok(!guide.isError, 'the guide works without a key');
	assert.match(text(guide), /api\/creation/);
});
await none.close();

const saveRoot = await mkdtemp(join(tmpdir(), 'ccmcp-save-'));
const saving = await connect('clip-good', { CLIPCLOUD_SAVE_DIR: saveRoot });
await t('CLIPCLOUD_SAVE_DIR saves every result and is in the instructions', async () => {
	assert.match(saving.getInstructions(), /saved automatically to/);
	const r = await gen(saving, { prompt: 'a boat' });
	assert.match(text(r), /saved: /);
	assert.equal((await readdir(saveRoot)).length, 1);
});
await t('relative save_dir goes under CLIPCLOUD_SAVE_DIR, files are never replaced', async () => {
	for (let i = 0; i < 2; i++) await gen(saving, { prompt: 'a hat', save_dir: 'blog', file_name: 'hero' });
	assert.deepEqual((await readdir(join(saveRoot, 'blog'))).sort(), ['hero-2.webp', 'hero.webp']);
});
await saving.close();
await rm(saveRoot, { recursive: true, force: true });

// Claude Desktop passes the default "${HOME}/Downloads/ClipCloud" of the extension setting without replacing ${HOME}.
const fakeHome = await mkdtemp(join(tmpdir(), 'ccmcp-home-'));
const homeEnv = { HOME: fakeHome, USERPROFILE: fakeHome };
await t('${HOME} in CLIPCLOUD_SAVE_DIR and ${DOWNLOADS} in save_dir are replaced', async () => {
	const c = await connect('clip-good', { ...homeEnv, CLIPCLOUD_SAVE_DIR: '${HOME}/Downloads/ClipCloud' });
	try {
		const target = join(fakeHome, 'Downloads', 'ClipCloud');
		assert.ok(c.getInstructions().includes(`saved automatically to ${target}`), 'instructions show the real folder');
		const r = await gen(c, { prompt: 'a fox', file_name: 'fox' });
		assert.equal(r.structuredContent.images[0].saved_path, join(target, 'fox.webp'));
		const d = await gen(c, { prompt: 'a fox', save_dir: '${DOWNLOADS}/pics', file_name: 'fox' });
		assert.equal(d.structuredContent.images[0].saved_path, join(fakeHome, 'Downloads', 'pics', 'fox.webp'));
		const h = await gen(c, { prompt: 'a fox', save_dir: '$HOME/home-pics', file_name: 'fox' });
		assert.equal(h.structuredContent.images[0].saved_path, join(fakeHome, 'home-pics', 'fox.webp'));
		assert.deepEqual((await readdir(fakeHome)).sort(), ['Downloads', 'home-pics'], 'no folder named ${HOME}');
	} finally {
		await c.close();
	}
});
await t('an unknown ${...} variable never becomes a folder', async () => {
	const c = await connect('clip-good', { ...homeEnv, CLIPCLOUD_SAVE_DIR: '${NOPE}/x' });
	try {
		assert.doesNotMatch(c.getInstructions(), /saved automatically/);
		const r = await gen(c, { prompt: 'a fox' });
		assert.ok(!r.isError);
		assert.equal(r.structuredContent.images[0].saved_path, undefined);
		const b = await gen(c, { prompt: 'a fox', save_dir: '${NOPE}/y' });
		assert.match(text(b), /contains a variable that could not be replaced/);
		assert.match(text(b), /1\. http/);
		assert.deepEqual((await readdir(fakeHome)).filter((n) => n.includes('$')), []);
	} finally {
		await c.close();
	}
});
await rm(fakeHome, { recursive: true, force: true });

await rm(tmp, { recursive: true, force: true });
mock.kill();
console.log(`${passed} passed`);
