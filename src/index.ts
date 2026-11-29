#!/usr/bin/env node
/** ClipCloud MCP server for one user on their computer (stdio). Needs the CLIPCLOUD_API_KEY environment variable. */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { DEFAULT_BASE, PANEL_URL, POLL_SECONDS } from './clipcloud.js';
import { absolute, createServer, memoryHistory } from './server.js';

const KEY = (process.env.CLIPCLOUD_API_KEY ?? '').trim();
const BASE = (process.env.CLIPCLOUD_BASE_URL ?? '').trim() || DEFAULT_BASE;
/** Only for tests: a shorter check interval than the 30 seconds the API asks for. */
const POLL_MS = Math.max(1, Number(process.env.CLIPCLOUD_POLL_SECONDS) || POLL_SECONDS) * 1000;
/** Optional default folder: when set, every finished image is also saved there. */
const RAW_SAVE_DIR = (process.env.CLIPCLOUD_SAVE_DIR ?? '').trim();
const SAVE_DIR = RAW_SAVE_DIR ? absolute(RAW_SAVE_DIR) : undefined;

const NO_KEY = `CLIPCLOUD_API_KEY is not set. Tell the user to get a free ClipCloud API key (it starts with "clip-") in the web panel ${PANEL_URL} or in the Telegram bot @clipcloudbot, add it as CLIPCLOUD_API_KEY to the env of the ClipCloud MCP server in their AI app settings, and restart the app.`;

function baseUrlProblem(): string | undefined {
	try {
		const u = new URL(BASE);
		if (u.protocol === 'https:') return undefined;
		if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return undefined;
	} catch {
		// reported below
	}
	return `CLIPCLOUD_BASE_URL must be an https:// address (got "${BASE}"). Remove it to use the default ${DEFAULT_BASE}.`;
}

const baseProblem = baseUrlProblem();
const server = createServer({
	mode: 'local',
	key: KEY || undefined,
	keyProblem: KEY ? undefined : NO_KEY,
	base: BASE,
	baseProblem,
	pollMs: POLL_MS,
	history: memoryHistory(),
	saveDir: SAVE_DIR,
	// Claude Code tells stdio servers the project folder in this variable
	projectDir: process.env.CLAUDE_PROJECT_DIR?.trim() || undefined,
});

await server.connect(new StdioServerTransport());
if (!KEY) console.error(`clipcloud-mcp: ${NO_KEY}`);
if (baseProblem) console.error(`clipcloud-mcp: ${baseProblem}`);
if (RAW_SAVE_DIR && !SAVE_DIR) {
	console.error(`clipcloud-mcp: CLIPCLOUD_SAVE_DIR "${RAW_SAVE_DIR}" has a variable that could not be replaced, so images are not saved automatically. Use a full path.`);
}
