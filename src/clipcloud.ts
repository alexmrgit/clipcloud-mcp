/** Small client for the ClipCloud REST API. Docs: https://clipcloud.cliplabs.top/docs/ */

export const DEFAULT_BASE = 'https://clipcloud.clipai.pro';
export const CREDIT_USD = 0.0025;
export const PANEL_URL = 'https://clipcloud.cliplabs.top/panel/';
export const PRICING_URL = 'https://clipcloud.cliplabs.top/pricing/';
export const TOP_UP = `Top up the balance in the ClipCloud web panel (${PANEL_URL}) or in the Telegram bot @clipcloudbot.`;

/** The API asks to check a generation every 30 seconds. */
export const POLL_SECONDS = 30;

/** Short notes for each style. The live list with sizes comes from GET /api/styles. */
export const STYLE_NOTES: Record<string, string> = {
	lowquality: 'draft, fastest and cheapest',
	'standard-512': 'fast, low quality',
	standard: 'fast, low quality',
	smallHQ: 'high quality, small',
	'HD-HQ': 'high quality, square, good default',
	'FullHD-HQ-h': 'best quality, horizontal',
	'FullHD-HQ-v': 'best quality, vertical',
	'standard-2': 'high quality (alternative model), wide',
	'standard-2-FullHD': 'high quality (alternative model), wide Full HD',
	'photorealistic-1': 'realistic photo',
	'photo-horizontal': 'realistic photo, large and wide',
	'photo-portrait': 'photo portrait',
	anime: 'anime',
	graffiti: 'graffiti on a wall',
	illustration: 'book illustration',
	oldphoto: 'vintage photo',
	baroque: 'baroque painting',
	aquarelle: 'watercolor',
	'pixel-art': 'pixel art',
	'pop-art': 'pop art',
	'pop-art-512': 'pop art, small',
	'neon-lines': 'neon line art',
	'neon-noir': 'neon noir',
	'tilt-shift': 'miniature effect, best for views from above',
	'HQ-4K-h': '4K horizontal, upscaled, output 3840x2048, slow',
	'HQ-768-512-h': 'high quality, horizontal',
	'HQ-832-448-h': 'high quality, horizontal',
	'HQ-832-640-h': 'high quality, horizontal',
	'HQ-1024-640-h': 'high quality, horizontal',
	'HQ-1200-640-h': 'high quality, horizontal',
	'HQ-1280-720-h': 'high quality, horizontal',
	'HQ-1920-1024-h': 'high quality, horizontal, upscaled',
	'HQ-512-768-v': 'high quality, vertical',
	'HQ-640-1024-v': 'high quality, vertical',
	'HQ-1024-1920-v': 'high quality, vertical, upscaled',
};

export type Json = Record<string, unknown>;

export interface Reply {
	status: number;
	body: Json;
}

/** An error whose message is safe and useful to show to the user and the AI assistant. */
export class ClipCloudError extends Error {}

/** A temporary problem (network, 429, 502-504): the generation may still be fine, check again later. */
export class TransientError extends ClipCloudError {}

/** "1.9 credits ($0.0048)"; amounts of a dollar or more are shown to the cent. */
export function credits(value: number): string {
	const amount = Math.round(value * 100) / 100;
	const usd = value * CREDIT_USD;
	const digits = usd >= 1 ? 2 : 4;
	return `${amount} credits ($${(Math.round(usd * 10 ** digits) / 10 ** digits).toFixed(digits)})`;
}

/** AbortSignal.any exists from Node 20.3; this also works on older versions. */
function anySignal(signals: AbortSignal[]): AbortSignal {
	const any = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any;
	if (any) return any(signals);
	const controller = new AbortController();
	for (const s of signals) {
		if (s.aborted) {
			controller.abort(s.reason);
			break;
		}
		s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
	}
	return controller.signal;
}

function withTimeout(ms: number, signal?: AbortSignal): AbortSignal {
	const timeout = AbortSignal.timeout(Math.max(1000, ms));
	return signal ? anySignal([signal, timeout]) : timeout;
}

export const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(new ClipCloudError('Cancelled.'));
		const t = setTimeout(resolve, Math.max(0, ms));
		signal?.addEventListener(
			'abort',
			() => {
				clearTimeout(t);
				reject(new ClipCloudError('Cancelled.'));
			},
			{ once: true },
		);
	});

/** API text without zero-width characters and the "Error!" prefix. */
export function clean(text: unknown): string {
	return String(text ?? '')
		.replace(/[\u200B-\u200D\uFEFF]/g, '')
		.replace(/^Error!\s*/i, '')
		.trim();
}

function sentence(text: string): string {
	const t = text.trim();
	return /[.!?]$/.test(t) ? t : `${t}.`;
}

function failure(reply: Reply, what: string): ClipCloudError {
	let text = clean(reply.body.message) || `${what} (HTTP ${reply.status})`;
	if (reply.body.errors && typeof reply.body.errors === 'object') {
		const details = Object.values(reply.body.errors as Record<string, unknown>)
			.flat()
			.map(String)
			.join(' ');
		if (details) text = `${sentence(text)} ${details}`;
	}
	text = sentence(text);
	if (reply.status === 401) {
		text += ` The API key is wrong or missing. Check the ClipCloud key in the AI app's settings for this MCP server (the CLIPCLOUD_API_KEY variable, or apikey= in the server address): it starts with "clip-". Get a key at ${PANEL_URL} or in @clipcloudbot.`;
	}
	if (reply.status === 429) text += ' Too many requests. Wait a minute and try again.';
	return new ClipCloudError(text);
}

const MAYBE_STARTED =
	'The generation may or may not have started, and it may be charged. Do not repeat the request automatically: tell the user, and check get_balance before trying again.';

export interface StartRequest {
	prompt: string;
	styleName: string;
	negative_prompt?: string;
	count?: number;
}

export interface Generation {
	state: 'done' | 'running' | 'failed';
	creationId: string;
	images: string[];
	censored: number;
	costCredits?: number;
	freeImagesUsed?: number;
	/** For failed: why. For running: an optional note (an unexpected answer or a temporary error). */
	message?: string;
}

const BLOCKED = 'All images were blocked by the content filter. Rephrase the prompt and ask the user before trying again.';

/** When each generation was last checked, so repeated calls keep to the 30-second rhythm the API asks for. */
const lastCheck = new Map<string, number>();
/** Old entries are dropped so a long-running (remote) server does not keep every ID forever. */
function markChecked(id: string) {
	const now = Date.now();
	lastCheck.set(id, now);
	if (lastCheck.size > 2000) {
		for (const [key, at] of lastCheck) if (now - at > 2 * 60 * 60 * 1000) lastCheck.delete(key);
	}
}

export class ClipCloud {
	constructor(
		private readonly key: string,
		private readonly base: string = DEFAULT_BASE,
		/** Sent as User-Agent, for example "clipcloud-mcp/0.1.0". */
		private readonly userAgent: string = 'clipcloud-mcp',
	) {}

	/**
	 * One API call. Network failures are retried only for GET (a POST may already have started a paid generation),
	 * and never past the deadline.
	 */
	async call(
		method: 'GET' | 'POST',
		path: string,
		body?: Json,
		opts: { signal?: AbortSignal; deadline?: number } = {},
	): Promise<Reply> {
		for (let attempt = 0; ; attempt++) {
			const left = opts.deadline ? opts.deadline - Date.now() : 60000;
			try {
				const res = await fetch(`${this.base.replace(/\/+$/, '')}${path}`, {
					method,
					headers: {
						Authorization: `Bearer ${this.key}`,
						...(body ? { 'Content-Type': 'application/json' } : {}),
						'User-Agent': this.userAgent,
					},
					body: body ? JSON.stringify(body) : undefined,
					signal: withTimeout(Math.min(60000, left), opts.signal),
				});
				const text = await res.text();
				let parsed: Json;
				try {
					const value = JSON.parse(text);
					parsed = value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : { message: text.slice(0, 300) };
				} catch {
					parsed = { message: text.slice(0, 300), notJson: true };
				}
				return { status: res.status, body: parsed };
			} catch (error) {
				if (opts.signal?.aborted) throw new ClipCloudError('Cancelled.');
				const reason = (error as Error).message;
				if (method !== 'GET') throw new ClipCloudError(`Could not reach ClipCloud (${reason}). ${MAYBE_STARTED}`);
				const pause = 3000 * 2 ** attempt;
				const deadline = opts.deadline ?? Infinity;
				if (attempt >= 3 || Date.now() + pause >= deadline) {
					throw new TransientError(`Could not reach ClipCloud (${reason}). Check the internet connection.`);
				}
				await sleep(pause, opts.signal);
			}
		}
	}

	async balance(): Promise<{ balance: number; freeLeft?: number }> {
		const reply = await this.call('GET', '/api/users/mybalance');
		if (reply.status !== 200 || reply.body.balance === undefined) throw failure(reply, 'Could not get the balance');
		return {
			balance: Number(reply.body.balance),
			freeLeft: reply.body.free_balance === undefined ? undefined : Number(reply.body.free_balance),
		};
	}

	async styles(): Promise<Array<{ name: string; width: number; height: number }>> {
		const reply = await this.call('GET', '/api/styles');
		if (reply.status !== 200 || !Array.isArray(reply.body.styles)) throw failure(reply, 'Could not get the styles');
		return (reply.body.styles as Json[]).map((s) => ({
			name: String(s.name),
			width: Number(s.width),
			height: Number(s.height),
		}));
	}

	/** Errors for a POST /api/creation: clear 4xx answers, or a warning that the generation may have started. */
	private startError(reply: Reply, what: string, startsGeneration: boolean): ClipCloudError {
		const message = clean(reply.body.message);
		if (reply.status === 400 && /not enough|balance|free generations/i.test(message)) {
			return new ClipCloudError(
				`Not enough balance: the 25 free images for today are used and the paid balance is empty. ${TOP_UP} The free images come back tomorrow. Do not retry.`,
			);
		}
		if (reply.status === 400 && /style/i.test(message)) {
			return new ClipCloudError(`${sentence(message)} Call list_styles to see the valid style names.`);
		}
		if (reply.status >= 400 && reply.status < 500) return failure(reply, what);
		if (!startsGeneration) return new ClipCloudError(`${what}: ClipCloud gave an unexpected answer (HTTP ${reply.status}). Try again later.`);
		return new ClipCloudError(`ClipCloud gave an unexpected answer to the request (HTTP ${reply.status}). ${MAYBE_STARTED}`);
	}

	/** Paid-mode price of a request, without starting it. */
	async estimate(request: StartRequest): Promise<number> {
		const reply = await this.call('POST', '/api/creation', { ...request, check_cost: true });
		if (reply.status !== 200 || reply.body.success !== true || typeof reply.body.cost !== 'number') {
			throw this.startError(reply, 'Could not estimate the cost', false);
		}
		return reply.body.cost;
	}

	/** Starts a generation and returns its ID. */
	async start(request: StartRequest): Promise<string> {
		const reply = await this.call('POST', '/api/creation', request as unknown as Json);
		const id = reply.body.creation_id;
		if (reply.status !== 200 || reply.body.success !== true || typeof id !== 'string' || !id) {
			throw this.startError(reply, 'Could not start the generation', true);
		}
		markChecked(id);
		return id;
	}

	/** Reads the state of a generation once. Throws TransientError for temporary problems. */
	async check(id: string, opts: { signal?: AbortSignal; deadline?: number } = {}): Promise<Generation> {
		markChecked(id);
		const reply = await this.call('GET', `/api/creation/${encodeURIComponent(id)}`, undefined, opts);
		if (reply.status === 429 || reply.status === 502 || reply.status === 503 || reply.status === 504) {
			throw new TransientError(`ClipCloud is busy or temporarily unavailable (HTTP ${reply.status}).`);
		}
		if (reply.status === 404 || reply.status === 500) {
			throw new ClipCloudError(
				`ClipCloud could not return generation ${id} (HTTP ${reply.status}). The ID may be unknown or expired, or the server had a temporary error. Do not start a new generation automatically: try get_image again later, or ask the user.`,
			);
		}
		if (reply.status === 400) {
			throw new ClipCloudError(`${failure(reply, 'Invalid request').message} Use the creation_id exactly as generate_image returned it.`);
		}
		if (reply.status !== 200) throw failure(reply, 'Could not check the generation');

		const b = reply.body;
		const censored = Number(b.censored ?? 0) || 0;
		if (Array.isArray(b.results)) {
			const images = (b.results as unknown[]).map(String).filter(Boolean);
			if (images.length) {
				return {
					state: 'done',
					creationId: id,
					images,
					censored,
					costCredits: typeof b.cost === 'number' ? b.cost : undefined,
					freeImagesUsed: typeof b.free_cost === 'number' ? b.free_cost : undefined,
				};
			}
			return {
				state: 'failed',
				creationId: id,
				images: [],
				censored,
				message: censored > 0 ? BLOCKED : 'The generation finished without images and ClipCloud gave no reason. Ask the user before trying again.',
			};
		}
		if (b.success === true && b.status === 'in_progress') return { state: 'running', creationId: id, images: [], censored };
		if (b.success === false && !b.notJson) {
			return {
				state: 'failed',
				creationId: id,
				images: [],
				censored,
				message: censored > 0 ? BLOCKED : `${sentence(clean(b.message) || 'The images were not made')} Ask the user before trying again.`,
			};
		}
		throw new TransientError('ClipCloud gave an unexpected answer.');
	}

	/**
	 * Waits for a generation until it is done or failed, or until the deadline (a timestamp).
	 * Keeps at least intervalMs between checks of the same generation, also across tool calls.
	 * Temporary errors do not end the wait; if the deadline comes first, the generation is reported as running.
	 */
	async waitFor(
		id: string,
		deadline: number,
		opts: { intervalMs: number; signal?: AbortSignal; onTick?: () => Promise<void> | void; checkAtLeastOnce?: boolean },
	): Promise<Generation> {
		let note: string | undefined;
		let checked = false;
		const since = lastCheck.get(id);
		let next = since === undefined ? Date.now() : Math.max(Date.now(), since + opts.intervalMs);
		for (;;) {
			if (next > deadline) {
				// a direct request for the result checks once even when there is no time to wait
				if (opts.checkAtLeastOnce && !checked) next = Date.now();
				else return { state: 'running', creationId: id, images: [], censored: 0, message: note };
			}
			while (Date.now() < next) {
				await sleep(Math.min(10000, next - Date.now()), opts.signal);
				await opts.onTick?.();
			}
			checked = true;
			try {
				const gen = await this.check(id, { signal: opts.signal, deadline: Math.max(deadline, Date.now() + 15000) });
				if (gen.state !== 'running') return gen;
				note = undefined;
			} catch (error) {
				if (!(error instanceof TransientError)) throw error;
				note = error.message;
			}
			next = Date.now() + opts.intervalMs;
		}
	}
}

const IMAGE_TYPES: Record<string, string> = { 'image/webp': 'webp', 'image/png': 'png', 'image/jpeg': 'jpg' };

/** The image type from the first bytes of the file. */
function sniff(data: Buffer): string | undefined {
	if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
	if (data.length >= 8 && data[0] === 0x89 && data.toString('latin1', 1, 4) === 'PNG') return 'image/png';
	if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
	return undefined;
}

export function extensionFor(mime: string): string {
	return IMAGE_TYPES[mime] ?? 'webp';
}

/** Downloads an image within the deadline. Returns the bytes and the image type. */
export async function download(url: string, opts: { signal?: AbortSignal; deadline: number }): Promise<{ data: Buffer; mime: string }> {
	let reason = 'no time left';
	for (let attempt = 0; attempt < 2; attempt++) {
		const left = opts.deadline - Date.now();
		if (left < 1500) break;
		try {
			const res = await fetch(url, { signal: withTimeout(Math.min(20000, left), opts.signal) });
			if (res.status === 404) throw new ClipCloudError(`The image link has expired (HTTP 404): ${url}`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = Buffer.from(await res.arrayBuffer());
			const expected = Number(res.headers.get('content-length') ?? 0);
			if (expected && !res.headers.get('content-encoding') && data.length !== expected) throw new Error('incomplete download');
			const header = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
			const mime = sniff(data) ?? (IMAGE_TYPES[header] ? header : undefined);
			if (!mime) throw new ClipCloudError(`The link did not return an image (${header || 'unknown type'}): ${url}`);
			return { data, mime };
		} catch (error) {
			if (opts.signal?.aborted) throw new ClipCloudError('Cancelled.');
			if (error instanceof ClipCloudError) throw error;
			reason = (error as Error).message;
			if (attempt === 0 && opts.deadline - Date.now() > 3000) await sleep(1500, opts.signal);
		}
	}
	throw new ClipCloudError(`Could not download the image in time (${reason}).`);
}
