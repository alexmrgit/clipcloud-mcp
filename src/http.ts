#!/usr/bin/env node
/**
 * ClipCloud MCP server over HTTP (Streamable HTTP, stateless) for many users, for https://clipcloud.cliplabs.top/mcp.
 * Every request carries the user's own ClipCloud key: "Authorization: Bearer clip-..." or "?apikey=clip-...".
 * It never writes files and keeps no keys: only a short list of recent generations per key hash, in memory.
 * Run it behind a reverse proxy (nginx) on 127.0.0.1.
 */
import { createHash } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { DEFAULT_BASE, PANEL_URL, POLL_SECONDS } from './clipcloud.js';
import { REMOTE_URL, createServer, memoryHistory, version, type History } from './server.js';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT) || 8796;
const PATH = '/mcp';
const BASE = (process.env.CLIPCLOUD_BASE_URL ?? '').trim() || DEFAULT_BASE;
/** Only for tests: a shorter check interval than the 30 seconds the API asks for. */
const POLL_MS = Math.max(1, Number(process.env.CLIPCLOUD_POLL_SECONDS) || POLL_SECONDS) * 1000;
const MAX_BODY = 256 * 1024;
/** Requests handled at the same time, in total and per key (each waiting tool call holds one for up to two minutes). */
const MAX_ACTIVE = Number(process.env.MAX_ACTIVE) || 50;
const MAX_ACTIVE_PER_KEY = Number(process.env.MAX_ACTIVE_PER_KEY) || 6;
/** Requests per client IP: a bucket of RATE_BURST that refills by RATE_PER_SECOND. */
const RATE_BURST = Number(process.env.RATE_BURST) || 60;
const RATE_PER_SECOND = Number(process.env.RATE_PER_SECOND) || 1;
const HISTORY_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_HISTORIES = 10_000;

const NO_KEY = `No ClipCloud API key was sent. Tell the user to get a free key (it starts with "clip-") in the web panel ${PANEL_URL} or in the Telegram bot @clipcloudbot, and to add it to this server's address in their AI app: ${REMOTE_URL}?apikey=clip-... (or send it as the header "Authorization: Bearer clip-...").`;
const BAD_KEY = `The ClipCloud API key sent to this server does not look right: it must start with "clip-" and contain no spaces. Tell the user to copy the key again from the web panel ${PANEL_URL} or @clipcloudbot and update the server address in their AI app: ${REMOTE_URL}?apikey=clip-...`;
const KEY_FORMAT = /^clip-[\x21-\x7e]{1,200}$/;

function baseUrlProblem(): string | undefined {
	try {
		const u = new URL(BASE);
		if (u.protocol === 'https:') return undefined;
		if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return undefined;
	} catch {
		// reported below
	}
	return `CLIPCLOUD_BASE_URL must be an https:// address (got "${BASE}").`;
}
const BASE_PROBLEM = baseUrlProblem();

const hash = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 32);

/** The key from the Authorization header, else from ?apikey= (or ?key=). */
function keyOf(req: IncomingMessage, url: URL): { key?: string; problem?: string } {
	const auth = req.headers.authorization?.trim();
	const fromHeader = auth && /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : undefined;
	const raw = fromHeader || url.searchParams.get('apikey')?.trim() || url.searchParams.get('key')?.trim();
	if (!raw) return { problem: NO_KEY };
	return KEY_FORMAT.test(raw) ? { key: raw } : { problem: BAD_KEY };
}

// Recent generations per key hash, so get_image without a creation_id works across requests.
const histories = new Map<string, { history: History; touched: number }>();
function historyFor(key: string | undefined): History {
	if (!key) return memoryHistory(0);
	const id = hash(key);
	let entry = histories.get(id);
	if (!entry) {
		if (histories.size >= MAX_HISTORIES) histories.delete(histories.keys().next().value as string);
		entry = { history: memoryHistory(20), touched: Date.now() };
	}
	entry.touched = Date.now();
	// re-insert so the Map stays ordered from least to most recently used
	histories.delete(id);
	histories.set(id, entry);
	return entry.history;
}

// Per-IP request buckets.
const buckets = new Map<string, { tokens: number; at: number }>();
function allowed(ip: string): boolean {
	const now = Date.now();
	const b = buckets.get(ip) ?? { tokens: RATE_BURST, at: now };
	b.tokens = Math.min(RATE_BURST, b.tokens + ((now - b.at) / 1000) * RATE_PER_SECOND);
	b.at = now;
	buckets.set(ip, b);
	if (b.tokens < 1) return false;
	b.tokens -= 1;
	return true;
}

setInterval(() => {
	const now = Date.now();
	for (const [id, e] of histories) if (now - e.touched > HISTORY_TTL_MS) histories.delete(id);
	for (const [ip, b] of buckets) if (b.tokens >= RATE_BURST - 1 && now - b.at > 60_000) buckets.delete(ip);
}, 5 * 60 * 1000).unref();

let active = 0;
const activePerKey = new Map<string, number>();

const CORS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
	'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
	'Access-Control-Expose-Headers': 'Mcp-Session-Id',
	'Access-Control-Max-Age': '86400',
};

function fail(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}) {
	if (res.headersSent) return res.end();
	res.writeHead(status, { 'Content-Type': 'application/json', ...CORS, ...extra });
	res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: status === 400 ? -32700 : -32000, message }, id: null }));
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolveBody, reject) => {
		let size = 0;
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				// stop collecting; the answer is sent and the connection closed by the caller
				if (size - chunk.length <= MAX_BODY) reject(Object.assign(new Error('too large'), { status: 413 }));
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

/** What a request asks for, for the log: "tools/call generate_image", "initialize", "batch". */
function describe(body: unknown): string {
	if (Array.isArray(body)) return 'batch';
	const m = body as { method?: unknown; params?: { name?: unknown } };
	if (typeof m?.method !== 'string') return 'response';
	const safe = (s: string) => s.slice(0, 40).replace(/[^\x21-\x7e]/g, '?');
	return m.method === 'tools/call' && typeof m.params?.name === 'string' ? `tools/call ${safe(m.params.name)}` : safe(m.method);
}

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

async function handle(req: IncomingMessage, res: ServerResponse) {
	const url = new URL(req.url ?? '/', 'http://localhost');
	if (url.pathname !== PATH) return fail(res, 404, 'Not found. The MCP endpoint is /mcp.');
	if (req.method === 'OPTIONS') {
		res.writeHead(204, CORS);
		return res.end();
	}
	// Stateless server: no server-to-client stream (GET) and no sessions to delete (DELETE).
	if (req.method !== 'POST') return fail(res, 405, 'Method not allowed. Send MCP messages with POST.', { Allow: 'POST, OPTIONS' });

	// Behind nginx on 127.0.0.1, the client address comes in X-Real-IP.
	const ip = (req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::1' ? (req.headers['x-real-ip'] as string) : undefined) || req.socket.remoteAddress || '?';
	if (!allowed(ip)) return fail(res, 429, 'Too many requests. Wait a little and try again.', { 'Retry-After': '10' });
	if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return fail(res, 415, 'Content-Type must be application/json.');

	let body: unknown;
	try {
		body = JSON.parse(await readBody(req));
	} catch (error) {
		const status = (error as { status?: number }).status;
		return status === 413 ? fail(res, 413, 'Request too large.', { Connection: 'close' }) : fail(res, 400, 'Parse error: the body is not valid JSON.');
	}

	const { key, problem } = keyOf(req, url);
	// Notifications (for example a cancelled call) are quick and must not be refused because of the limits below.
	const notification = !Array.isArray(body) && typeof (body as { method?: unknown })?.method === 'string' && !('id' in (body as object));
	const keyId = key && !notification ? hash(key) : '';
	if (!notification && active >= MAX_ACTIVE) return fail(res, 503, 'The server is busy. Try again in a minute.', { 'Retry-After': '30' });
	if (keyId && (activePerKey.get(keyId) ?? 0) >= MAX_ACTIVE_PER_KEY) {
		return fail(res, 429, 'Too many requests at the same time with this API key. Wait for the running ones to finish.', { 'Retry-After': '30' });
	}

	if (!notification) active++;
	if (keyId) activePerKey.set(keyId, (activePerKey.get(keyId) ?? 0) + 1);
	const started = Date.now();
	const what = describe(body);
	for (const [name, value] of Object.entries(CORS)) res.setHeader(name, value);
	const server = createServer({
		mode: 'remote',
		key,
		keyProblem: problem,
		base: BASE,
		baseProblem: BASE_PROBLEM,
		pollMs: POLL_MS,
		history: historyFor(key),
	});
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
	let done = false;
	const finish = () => {
		if (done) return;
		done = true;
		if (!notification) active--;
		if (keyId) {
			const left = (activePerKey.get(keyId) ?? 1) - 1;
			if (left > 0) activePerKey.set(keyId, left);
			else activePerKey.delete(keyId);
		}
		transport.close().catch(() => undefined);
		server.close().catch(() => undefined);
		if (what.startsWith('tools/call')) log(`${what} ${res.statusCode} ${Date.now() - started}ms`);
	};
	res.on('close', finish);
	try {
		await server.connect(transport);
		await transport.handleRequest(req, res, body);
	} catch (error) {
		log(`error in ${what}: ${(error as Error)?.message ?? String(error)}`);
		fail(res, 500, 'Internal error.');
		finish();
	}
}

const http = createHttpServer((req, res) => {
	handle(req, res).catch(() => fail(res, 500, 'Internal error.'));
});
http.headersTimeout = 20_000;
http.requestTimeout = 60_000; // time to receive the request; nginx sends it only once complete
http.keepAliveTimeout = 5_000;
http.listen(PORT, HOST, () => log(`clipcloud-mcp ${version} remote server on http://${HOST}:${PORT}${PATH}${BASE_PROBLEM ? ` (${BASE_PROBLEM})` : ''}`));

function stop() {
	log('stopping');
	http.close(() => process.exit(0));
	http.closeIdleConnections();
	setTimeout(() => process.exit(0), 10_000).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
