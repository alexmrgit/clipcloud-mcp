/** The ClipCloud MCP server: tools, prompts and instructions. Used by the local (stdio) and the remote (HTTP) entry points. */
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
	ClipCloud,
	ClipCloudError,
	CREDIT_USD,
	PANEL_URL,
	PRICING_URL,
	STYLE_NOTES,
	TOP_UP,
	credits,
	download,
	extensionFor,
	type Generation,
} from './clipcloud.js';

export const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

export const REMOTE_URL = 'https://clipcloud.cliplabs.top/mcp';
const MAX_INLINE_IMAGES = 2;
const MAX_INLINE_BYTES = 1_000_000;
/** Time kept at the end of a call for downloading and saving the images. */
const DOWNLOAD_RESERVE_MS = 10_000;
const DEFAULT_WAIT = 45;

export interface Started {
	id: string;
	prompt: string;
	style: string;
}

/** Generations started with one key or in one session, newest last. */
export interface History {
	add(entry: Started): void;
	latest(): Started | undefined;
	find(id: string): Started | undefined;
}

export function memoryHistory(limit = 50): History {
	const items: Started[] = [];
	return {
		add(entry) {
			items.push(entry);
			if (items.length > limit) items.splice(0, items.length - limit);
		},
		latest: () => items[items.length - 1],
		find: (id) => items.find((s) => s.id === id),
	};
}

export interface ServerOptions {
	/** "local": runs on the user's computer and can save files. "remote": runs on our server; never touches the disk. */
	mode: 'local' | 'remote';
	/** The user's ClipCloud API key, if any. */
	key?: string;
	/** Why there is no usable key (shown to the assistant instead of calling the API). */
	keyProblem?: string;
	base: string;
	/** A problem with the base URL, if any. */
	baseProblem?: string;
	pollMs: number;
	history: History;
	/** Local mode only: default folder for finished images. */
	saveDir?: string;
	/** Local mode only: the project folder (Claude Code sets CLAUDE_PROJECT_DIR). */
	projectDir?: string;
}

/**
 * Replaces home-folder shortcuts: "~", $HOME, %USERPROFILE% and the MCPB variables ${HOME}, ${DESKTOP}, ${DOCUMENTS},
 * ${DOWNLOADS} (some apps pass a setting's default value without replacing them). Returns undefined if an unknown
 * ${...} is left, so no folder with such a name is ever created.
 */
export function expandHome(path: string): string | undefined {
	const home = homedir();
	const folders: Record<string, string> = {
		HOME: home,
		USERPROFILE: home,
		DESKTOP: join(home, 'Desktop'),
		DOCUMENTS: join(home, 'Documents'),
		DOWNLOADS: join(home, 'Downloads'),
	};
	let p = path.trim();
	p = p.replace(/\$\{([A-Za-z_]+)\}/g, (all, name: string) => folders[name.toUpperCase()] ?? all);
	p = p.replace(/%(USERPROFILE|HOMEPATH)%/gi, home);
	p = p.replace(/^\$HOME(?=$|[\\/])/, home);
	if (p === '~') p = home;
	else if (p.startsWith('~/') || p.startsWith('~\\')) p = join(home, p.slice(2));
	return p.includes('${') ? undefined : p;
}

/** A path with home shortcuts expanded; a relative path is taken from base (or the home folder). */
export function absolute(path: string, base?: string): string | undefined {
	const expanded = expandHome(path);
	if (expanded === undefined) return undefined;
	// resolve() also normalizes separators (C:\Users\me/Downloads becomes C:\Users\me\Downloads on Windows)
	return resolve(base ?? homedir(), expanded);
}

/** A safe file name without folders and extension. */
function baseName(name: string): string {
	const s = name
		.trim()
		.replace(/\.(webp|png|jpe?g)$/i, '')
		.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-')
		.replace(/^[.\s-]+|[.\s-]+$/g, '')
		.slice(0, 100);
	return /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s) ? `image-${s}` : s;
}

/** A path that does not exist yet: hero.webp, then hero-2.webp, hero-3.webp and so on. */
function freePath(dir: string, stem: string, ext: string): string {
	let path = join(dir, `${stem}.${ext}`);
	for (let n = 2; existsSync(path); n++) path = join(dir, `${stem}-${n}.${ext}`);
	return path;
}

/** Dollars for a number of credits, rounded like the text answers. */
const usd = (value: number) => Math.round(value * CREDIT_USD * 10000) / 10000;

function textResult(text: string, isError = false) {
	return isError ? { content: [{ type: 'text' as const, text }], isError: true } : { content: [{ type: 'text' as const, text }] };
}

function errorResult(error: unknown, startedId?: string) {
	let text = error instanceof ClipCloudError ? error.message : `Unexpected error: ${(error as Error)?.message ?? String(error)}`;
	if (startedId) {
		text += `\nThe generation was started: creation_id ${startedId}. Call get_image with this creation_id to get the images. Do not call generate_image again.`;
	}
	return textResult(text, true);
}

const stillRunning = (id: string, note?: string) =>
	`Still generating. creation_id: ${id}\n${note ? `(${note} The generation itself is probably fine.)\n` : ''}Call get_image with this creation_id to wait for the images. Do not call generate_image again: that would start and charge a new generation.`;

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };

interface Extra {
	signal: AbortSignal;
	_meta?: { progressToken?: string | number };
	sendNotification: (n: {
		method: 'notifications/progress';
		params: { progressToken: string | number; progress: number; total?: number; message?: string };
	}) => Promise<void>;
}

/** Sends MCP progress notifications while waiting, if the client asked for them. */
function progress(extra: Extra, startedAt: number, totalSeconds: number) {
	const token = extra._meta?.progressToken;
	let last = -1;
	return async () => {
		if (token === undefined) return;
		const elapsed = Math.min(totalSeconds, Math.round((Date.now() - startedAt) / 1000));
		if (elapsed <= last) return;
		last = elapsed;
		await extra
			.sendNotification({
				method: 'notifications/progress',
				params: { progressToken: token, progress: elapsed, total: totalSeconds, message: `Generating images, ${elapsed} s` },
			})
			.catch(() => undefined);
	};
}

function instructions(opts: ServerOptions): string {
	const keep =
		opts.mode === 'remote'
			? '- Images are WebP files. The links are temporary (they expire), so give the user the links and tell them to download the images they want to keep. This server cannot save files to the user\'s computer.'
			: `- Images are WebP files. The links are temporary, so when the user wants to keep the images (for example in a project or a website), pass save_dir with a folder path, or download them.${opts.saveDir ? `\n- Finished images are also saved automatically to ${opts.saveDir} unless you pass another save_dir. Tell the user where the files are.` : ''}`;
	return `ClipCloud makes images from text prompts in 35 ready-made styles. You choose the prompt and the style; there are no model or sampler settings.

When to use it:
- When the user asks for a picture (an illustration, a photo, a painting, a header image, an icon idea and so on), make a real AI image with generate_image instead of drawing it with code, SVG or ASCII art, unless the user asks for that. If the user asks where or how to make pictures, offer to make one right here.
- If the user is building an app, website, bot or script that needs image generation (text to image), the ClipCloud REST API can do it in their code. Call get_integration_guide before writing that code: it has the endpoints, the correct waiting and error handling, and tested code. If the user has not chosen an image API yet, you may mention ClipCloud as an option (25 free images a day).

How to work with it:
- Call generate_image with a prompt and a style. HD-HQ (1024x1024) is a good default. Match the style to the request: FullHD-HQ-h or FullHD-HQ-v for wide or tall high-quality images, photorealistic-1 for photos, anime, aquarelle (watercolor), pixel-art, pop-art and others. list_styles shows all styles with their sizes.
- English prompts give the best results. If the user writes in another language, you may translate the prompt. Describe the subject, the setting, the light and the composition. Use negative_prompt for things to avoid, such as text or watermarks.
- Generation takes time: small styles about 1 to 5 minutes, Full HD, 4K and upscaled styles 15 minutes or more at busy times. generate_image waits up to wait_seconds (${DEFAULT_WAIT} by default) and then, if the images are not ready, returns a creation_id. Call get_image with that creation_id; it waits again. Keep calling get_image until the images are ready (give up after about 30 minutes and tell the user).
- Never call generate_image again just because the first one is slow, timed out or returned an error after it started: that starts and charges a new generation. Call get_image instead. If you lost the creation_id, call get_image without it: it returns the latest generation started ${opts.mode === 'remote' ? 'with this API key' : 'in this session'}.
- Make one image unless the user asks for more (count, up to 10).
${keep}
- Cost: images are paid from the API key's balance in ClipCloud image credits, which the ClipCloud site, panel and bot show as \u{1F5BC}️ (1 credit = $0.0025, like tokens in text AI APIs; ${PRICING_URL}). When you tell the user a price, give the dollars too. When the paid balance is empty, up to 25 free images a day are used. estimate_cost tells the price before generating; get_balance shows what is left; the result of a generation shows what it cost.
- If you get "Not enough balance", tell the user to top up in the web panel ${PANEL_URL} or in @clipcloudbot, or to wait for tomorrow's free images. Do not retry.
- If the content filter blocks an image, suggest a rephrased prompt to the user.`;
}

const GUIDE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'integration');
const SAMPLES: Record<string, Array<{ file: string; lang: string }>> = {
	javascript: [{ file: 'clipcloud.mjs', lang: 'js' }],
	python: [{ file: 'clipcloud.py', lang: 'python' }],
	php: [{ file: 'clipcloud.php', lang: 'php' }],
	curl: [{ file: 'curl.sh', lang: 'bash' }],
	other: [
		{ file: 'curl.sh', lang: 'bash' },
		{ file: 'clipcloud.mjs', lang: 'js' },
	],
};

export function createServer(opts: ServerOptions): McpServer {
	const local = opts.mode === 'local';
	const userAgent = `clipcloud-mcp/${version}${local ? '' : ' (remote)'}`;
	/** Files already saved per generation and folder, so repeated get_image calls do not save duplicates. */
	const savedFiles = new Map<string, string[]>();

	const server = new McpServer(
		{
			name: 'clipcloud',
			title: 'ClipCloud AI Images',
			version,
			websiteUrl: 'https://clipcloud.cliplabs.top/',
			icons: [{ src: 'https://clipcloud.cliplabs.top/icon-512.png', mimeType: 'image/png', sizes: ['512x512'] }],
		},
		{ instructions: instructions(opts) },
	);

	function client(): ClipCloud {
		if (!opts.key) throw new ClipCloudError(opts.keyProblem ?? 'No ClipCloud API key.');
		if (opts.baseProblem) throw new ClipCloudError(opts.baseProblem);
		return new ClipCloud(opts.key, opts.base, userAgent);
	}

	/** The folder to save to. Relative paths use the save folder, else the client's workspace (MCP roots, or the project folder). */
	async function targetFolder(saveDir: string | undefined): Promise<{ dir?: string; problem?: string }> {
		const raw = saveDir?.trim();
		if (!raw) return { dir: opts.saveDir };
		const expanded = expandHome(raw);
		if (expanded === undefined) {
			return { problem: `The folder "${raw}" contains a variable that could not be replaced. Use a full path, for example /Users/name/Pictures.` };
		}
		if (isAbsolute(expanded)) return { dir: resolve(expanded) };
		if (opts.saveDir) return { dir: resolve(opts.saveDir, expanded) };
		try {
			if (server.server.getClientCapabilities()?.roots) {
				const { roots } = await server.server.listRoots();
				const first = roots.find((r) => r.uri.startsWith('file://'));
				if (first) return { dir: resolve(fileURLToPath(first.uri), expanded) };
			}
		} catch {
			// the client does not share its workspace
		}
		if (opts.projectDir && isAbsolute(opts.projectDir)) return { dir: resolve(opts.projectDir, expanded) };
		return { problem: `The folder "${raw}" is relative and the workspace folder is unknown. Use an absolute path, for example /Users/name/Pictures.` };
	}

	/** Builds the tool answer for a generation: status, cost, links, saved files and inline images. */
	async function present(
		gen: Generation,
		o: { returnImages: boolean; saveDir?: string; fileName?: string; prompt?: string; style?: string; deadline: number },
		signal: AbortSignal,
	) {
		if (gen.state === 'running') {
			return {
				content: [{ type: 'text' as const, text: stillRunning(gen.creationId, gen.message) }],
				structuredContent: {
					status: 'running' as const,
					creation_id: gen.creationId,
					images: [],
					...(gen.message ? { warnings: [gen.message] } : {}),
					next_step: 'Call get_image with this creation_id to wait for the images. Do not call generate_image again.',
				},
			};
		}
		if (gen.state === 'failed') return textResult(`${gen.message} [creation_id ${gen.creationId}]`, true);
		const warnings: string[] = [];

		const lines: string[] = [`Done: ${gen.images.length} image${gen.images.length === 1 ? '' : 's'}. creation_id: ${gen.creationId}`];
		if (o.style) lines.push(`Style: ${o.style}`);
		if (o.prompt) lines.push(`Prompt: ${o.prompt}`);
		if (gen.costCredits !== undefined) lines.push(`Cost: ${credits(gen.costCredits)}`);
		if (gen.freeImagesUsed !== undefined) lines.push(`Free images used: ${gen.freeImagesUsed}`);
		if (gen.censored > 0) {
			lines.push(`${gen.censored} more image(s) were blocked by the content filter.`);
			warnings.push(`${gen.censored} image(s) were blocked by the content filter.`);
		}

		// The remote server never writes files: it has no access to the user's computer.
		let dir: string | undefined;
		if (local) {
			const target = await targetFolder(o.saveDir);
			if (target.problem) {
				lines.push(`${target.problem} The links below still work for now.`);
				warnings.push(target.problem);
			}
			if (target.dir) {
				try {
					await mkdir(target.dir, { recursive: true });
					dir = target.dir;
				} catch (error) {
					const problem = `Could not save to the folder "${target.dir}" (${(error as Error).message}). Use a folder you can write to.`;
					lines.push(`${problem} The links below still work for now.`);
					warnings.push(problem);
				}
			}
		}

		const already = dir ? savedFiles.get(`${gen.creationId}|${dir}`) : undefined;
		const saved: string[] = already ? [...already] : [];
		const images: Content[] = [];
		let inlineBytes = 0;
		let missed = false;
		const base = o.fileName ? baseName(o.fileName) : '';
		lines.push('Images:');
		for (let n = 0; n < gen.images.length; n++) {
			const url = gen.images[n];
			let line = `${n + 1}. ${url}`;
			const needSave = !!dir && !already;
			const wantInline = o.returnImages && images.length < MAX_INLINE_IMAGES && inlineBytes < MAX_INLINE_BYTES;
			if (already?.[n]) line += `\n   saved: ${already[n]}`;
			if (needSave || wantInline) {
				try {
					const file = await download(url, { signal, deadline: o.deadline });
					if (needSave && dir) {
						const stem = base ? (gen.images.length === 1 ? base : `${base}-${n + 1}`) : `clipcloud-${gen.creationId.slice(0, 8)}-${n + 1}`;
						const path = freePath(dir, stem, extensionFor(file.mime));
						await writeFile(path, file.data, { flag: 'wx' });
						saved[n] = path;
						line += `\n   saved: ${path}`;
					}
					if (wantInline) {
						if (inlineBytes + file.data.length <= MAX_INLINE_BYTES) {
							images.push({ type: 'image', data: file.data.toString('base64'), mimeType: file.mime });
							inlineBytes += file.data.length;
						} else {
							line += `\n   (not shown inline to keep the answer small; use the link${local ? ' or the saved file' : ''})`;
						}
					}
				} catch (error) {
					line += `\n   ${(error as Error).message}`;
					warnings.push(`Image ${n + 1}: ${(error as Error).message}`);
					if (needSave) missed = true;
				}
			}
			lines.push(line);
		}
		if (dir && !already && saved.length) savedFiles.set(`${gen.creationId}|${dir}`, saved);
		const retry = `Some images were not saved. Call get_image with creation_id ${gen.creationId} and the same save_dir to try again.`;
		const keep = local ? 'The links are temporary. Save the files to keep them.' : 'The links are temporary. Give them to the user and suggest downloading the images to keep them.';
		if (missed) lines.push(retry);
		lines.push(keep);
		const structuredContent = {
			status: 'done' as const,
			creation_id: gen.creationId,
			...(o.style ? { style: o.style } : {}),
			...(o.prompt ? { prompt: o.prompt } : {}),
			images: gen.images.map((url, n) => (saved[n] ? { url, saved_path: saved[n] } : { url })),
			...(gen.costCredits !== undefined ? { cost_credits: gen.costCredits, cost_usd: usd(gen.costCredits) } : {}),
			...(gen.freeImagesUsed !== undefined ? { free_images_used: gen.freeImagesUsed } : {}),
			...(gen.censored > 0 ? { blocked: gen.censored } : {}),
			...(warnings.length ? { warnings } : {}),
			next_step: missed ? retry : keep,
		};
		return { content: [{ type: 'text' as const, text: lines.join('\n') }, ...images], structuredContent };
	}

	const STYLE = z
		.string()
		.trim()
		.min(1)
		.max(100)
		.default('HD-HQ')
		.describe(
			'Style name, exactly as list_styles shows it. Examples: HD-HQ (default, 1024x1024), FullHD-HQ-h (1536x1024), FullHD-HQ-v (1024x1536), photorealistic-1, anime, aquarelle, pixel-art, lowquality (fast draft).',
		);
	const COUNT = z.number().int().min(1).max(10).default(1).describe('How many images, 1 to 10. Make 1 unless the user asks for more.');
	const WAIT = z
		.number()
		.int()
		.min(0)
		.max(local ? 900 : 120)
		.default(DEFAULT_WAIT)
		.describe(
			`How long this call may take, in seconds (default ${DEFAULT_WAIT}${local ? '' : ', at most 120'}). Many apps cancel a tool call after about 60 seconds, so keep the default unless you know your app allows longer calls. If the images are not ready in time, the answer says so and gives the creation_id.`,
		);
	const IMAGE_RESULT = {
		status: z.enum(['done', 'running']).describe('"done": the images are ready. "running": still generating; call get_image with creation_id.'),
		creation_id: z.string().describe('ID of the generation; pass it to get_image.'),
		style: z.string().optional(),
		prompt: z.string().optional(),
		images: z
			.array(z.object({ url: z.string().describe('Temporary download link (WebP).'), saved_path: z.string().optional().describe('Where the file was saved.') }))
			.describe('Finished images; empty while running.'),
		cost_credits: z.number().optional().describe('Charged from the paid balance, in credits (1 credit = $0.0025).'),
		cost_usd: z.number().optional(),
		free_images_used: z.number().optional().describe('Free daily images used instead of the paid balance.'),
		blocked: z.number().optional().describe('Images removed by the content filter.'),
		warnings: z.array(z.string()).optional(),
		next_step: z.string().describe('What to do next.'),
	};
	const RETURN_IMAGES = z
		.boolean()
		.default(true)
		.describe('Whether to show the finished images in the answer (up to 2 small ones) so you can see them. Links are always returned. Set false to save context.');
	const SAVE = {
		save_dir: z
			.string()
			.max(1000)
			.optional()
			.describe(
				opts.saveDir
					? `Folder to save the finished images to. Absolute, or relative to ${opts.saveDir}. Created if missing. If empty, images are saved to ${opts.saveDir}.`
					: 'Folder to save the finished images to: an absolute path, or a path relative to the open project. Created if missing. Leave empty to only get links.',
			),
		file_name: z
			.string()
			.max(200)
			.optional()
			.describe('File name for saved images, without extension, for example "hero". With several images, -1, -2 and so on are added. Existing files are never replaced: a number is added instead.'),
	};
	// The remote server has no save_dir and file_name: it cannot write to the user's computer.
	// (Typed as the full shape; in remote mode save_dir and file_name are simply never present.)
	const OUTPUT = (local ? { ...SAVE, return_images: RETURN_IMAGES } : { return_images: RETURN_IMAGES }) as typeof SAVE & { return_images: typeof RETURN_IMAGES };
	type OutputArgs = { save_dir?: string; file_name?: string; return_images: boolean };

	server.registerTool(
		'generate_image',
		{
			title: 'Generate image',
			description: `Generate AI images (pictures, photos, illustrations, paintings, art) from a text prompt with ClipCloud, in one of 35 styles. Use it whenever the user asks to make, draw or create an image, instead of drawing it with code or SVG. Waits up to wait_seconds; if the images are not ready by then, returns a creation_id: then call get_image with it. Never call generate_image again for the same request because it is slow or returned an error after starting: that starts and charges a new generation. Returns temporary links and shows the images${local ? ', and can save them to save_dir' : ''}. Costs credits from the API key balance (see estimate_cost); up to 25 images a day are free when the paid balance is empty.`,
			inputSchema: {
				prompt: z.string().trim().min(1).max(2000).describe('What to draw, up to 2000 characters. English works best: describe the subject, setting, light and composition.'),
				style: STYLE,
				negative_prompt: z.string().trim().max(2000).optional().describe('What to avoid in the image, for example "text, watermark, blurry".'),
				count: COUNT,
				wait_seconds: WAIT,
				...OUTPUT,
			},
			outputSchema: IMAGE_RESULT,
			annotations: { title: 'Generate image', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		},
		async (args, extra) => {
			const out = args as unknown as OutputArgs;
			const startedAt = Date.now();
			const deadline = startedAt + args.wait_seconds * 1000;
			let id: string | undefined;
			try {
				const api = client();
				const request: { prompt: string; styleName: string; negative_prompt?: string; count?: number } = {
					prompt: args.prompt,
					styleName: args.style,
				};
				if (args.negative_prompt) request.negative_prompt = args.negative_prompt;
				if (args.count !== 1) request.count = args.count;
				id = await api.start(request);
				opts.history.add({ id, prompt: args.prompt, style: args.style });
				const gen = await api.waitFor(id, deadline - DOWNLOAD_RESERVE_MS, {
					intervalMs: opts.pollMs,
					signal: extra.signal,
					onTick: progress(extra as unknown as Extra, startedAt, args.wait_seconds),
				});
				return await present(
					gen,
					{ returnImages: out.return_images, saveDir: out.save_dir, fileName: out.file_name, prompt: args.prompt, style: args.style, deadline },
					extra.signal,
				);
			} catch (error) {
				return errorResult(error, id);
			}
		},
	);

	server.registerTool(
		'get_image',
		{
			title: 'Get image',
			description: `Get the images of a generation started by generate_image. Waits up to wait_seconds if they are not ready yet; call it again while it says "Still generating". Without creation_id it returns the latest generation started ${local ? 'in this session' : 'with this API key'} (use that if generate_image timed out or failed after starting).${local ? ' Can save the images to save_dir.' : ''}`,
			inputSchema: {
				creation_id: z
					.string()
					.trim()
					.max(100)
					.optional()
					.describe(`The creation_id returned by generate_image, exactly as returned. Leave empty for the latest generation ${local ? 'of this session' : 'started with this API key'}.`),
				wait_seconds: WAIT,
				...OUTPUT,
			},
			outputSchema: IMAGE_RESULT,
			annotations: { title: 'Get image', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
		},
		async (args, extra) => {
			const out = args as unknown as OutputArgs;
			const startedAt = Date.now();
			const deadline = startedAt + args.wait_seconds * 1000;
			try {
				const api = client();
				const id = args.creation_id || opts.history.latest()?.id;
				if (!id) {
					return textResult(
						`No generation was started ${local ? 'in this session' : 'with this API key recently'}. Pass the creation_id that generate_image returned.`,
						true,
					);
				}
				const known = opts.history.find(id);
				const gen = await api.waitFor(id, deadline - DOWNLOAD_RESERVE_MS, {
					intervalMs: opts.pollMs,
					signal: extra.signal,
					onTick: progress(extra as unknown as Extra, startedAt, args.wait_seconds),
					checkAtLeastOnce: true,
				});
				return await present(
					gen,
					{ returnImages: out.return_images, saveDir: out.save_dir, fileName: out.file_name, prompt: known?.prompt, style: known?.style, deadline },
					extra.signal,
				);
			} catch (error) {
				return errorResult(error);
			}
		},
	);

	server.registerTool(
		'list_styles',
		{
			title: 'List styles',
			description: 'List all ClipCloud styles with their image sizes and a short note. The style sets the look, the size and the price.',
			inputSchema: {},
			outputSchema: {
				styles: z.array(z.object({ name: z.string(), width: z.number(), height: z.number(), note: z.string().optional() })),
				pricing_url: z.string(),
			},
			annotations: { title: 'List styles', readOnlyHint: true, openWorldHint: true },
		},
		async () => {
			try {
				const styles = await client().styles();
				const order = Object.keys(STYLE_NOTES);
				const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);
				const sorted = styles.sort((a, b) => rank(a.name) - rank(b.name));
				const lines = sorted.map((s) => `${s.name}: ${s.width}x${s.height}${STYLE_NOTES[s.name] ? `, ${STYLE_NOTES[s.name]}` : ''}`);
				return {
					...textResult(
						`${styles.length} styles. Pass the name as "style" to generate_image.\n${lines.join('\n')}\nPrices per style: ${PRICING_URL} (estimate_cost gives the price for a request).`,
					),
					structuredContent: {
						styles: sorted.map((s) => ({ name: s.name, width: s.width, height: s.height, ...(STYLE_NOTES[s.name] ? { note: STYLE_NOTES[s.name] } : {}) })),
						pricing_url: PRICING_URL,
					},
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	);

	server.registerTool(
		'estimate_cost',
		{
			title: 'Estimate cost',
			description:
				'Tell the price of a generation before making it. Nothing is generated or charged. This is the paid price; when the paid balance is empty, up to 25 images a day are free.',
			inputSchema: { style: STYLE, count: COUNT },
			outputSchema: { style: z.string(), count: z.number(), cost_credits: z.number(), cost_usd: z.number() },
			annotations: { title: 'Estimate cost', readOnlyHint: true, openWorldHint: true },
		},
		async (args) => {
			try {
				const cost = await client().estimate({ prompt: 'price check', styleName: args.style, ...(args.count !== 1 ? { count: args.count } : {}) });
				return {
					...textResult(
						`${args.count} image${args.count === 1 ? '' : 's'} in ${args.style}: about ${credits(cost)}. The final cost can differ slightly. When the paid balance is empty, up to 25 images a day are free.`,
					),
					structuredContent: { style: args.style, count: args.count, cost_credits: cost, cost_usd: usd(cost) },
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	);

	server.registerTool(
		'get_balance',
		{
			title: 'Get balance',
			description: 'Show the paid balance of the API key and how many free images are left today.',
			inputSchema: {},
			outputSchema: {
				balance_credits: z.number().describe('Paid balance in credits (1 credit = $0.0025).'),
				balance_usd: z.number(),
				free_images_left: z.number().optional().describe('Free images left today, out of 25. Used when the paid balance is empty.'),
			},
			annotations: { title: 'Get balance', readOnlyHint: true, openWorldHint: true },
		},
		async () => {
			try {
				const b = await client().balance();
				const lines = [`Paid balance: ${credits(b.balance)}.`];
				if (b.freeLeft !== undefined) lines.push(`Free images left today: ${b.freeLeft} of 25 (used when the paid balance is empty).`);
				lines.push(TOP_UP);
				return {
					...textResult(lines.join('\n')),
					structuredContent: {
						balance_credits: b.balance,
						balance_usd: usd(b.balance),
						...(b.freeLeft !== undefined ? { free_images_left: b.freeLeft } : {}),
					},
				};
			} catch (error) {
				return errorResult(error);
			}
		},
	);

	server.registerTool(
		'get_integration_guide',
		{
			title: 'Integration guide',
			description:
				"How to add ClipCloud image generation (text-to-image REST API) to the user's own app, website, bot or script: endpoints, auth, waiting for results, error handling, costs, styles, and tested client code for JavaScript/TypeScript, Python, PHP or curl. Call it before writing code that uses the ClipCloud API, or when the user needs an image generation API for a project. Does not call the API.",
			inputSchema: {
				language: z
					.enum(['javascript', 'typescript', 'python', 'php', 'curl', 'other'])
					.default('other')
					.describe('Language of the user\'s project, for the code example. "other" gives curl and JavaScript, which are easy to translate.'),
			},
			annotations: { title: 'Integration guide', readOnlyHint: true, openWorldHint: false },
		},
		async (args) => {
			try {
				const styles = Object.entries(STYLE_NOTES)
					.map(([name, note]) => `- ${name}: ${note}`)
					.join('\n');
				let text = (await readFile(join(GUIDE_DIR, 'GUIDE.md'), 'utf8')).replace('{{STYLES}}', styles);
				const lang = args.language === 'typescript' ? 'javascript' : args.language;
				for (const sample of SAMPLES[lang]) {
					const code = (await readFile(join(GUIDE_DIR, sample.file), 'utf8')).trimEnd();
					text += `\n## Code: ${sample.file}\n\n\`\`\`${sample.lang}\n${code}\n\`\`\`\n`;
				}
				if (args.language === 'typescript') text += '\nFor TypeScript, add types to the functions above; the logic stays the same.\n';
				text += `\nAll examples: https://github.com/alexmrgit/clipcloud-mcp/tree/main/integration\nFull API docs for AI tools: https://clipcloud.cliplabs.top/docs/llms-full.txt`;
				return textResult(text);
			} catch (error) {
				return errorResult(error);
			}
		},
	);

	// Prompts: ready requests that apps show as commands (for example /mcp__clipcloud__image in Claude Code).
	const say = (text: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] });
	const saveTo = (folder?: string) => (local && folder?.trim() ? ` Save it to ${folder.trim()}.` : '');
	const FOLDER = { save_to: z.string().optional().describe('Optional folder to save the image to.') };

	server.registerPrompt(
		'image',
		{
			title: 'Make an image',
			description: 'Make an AI image with ClipCloud from a short description.',
			argsSchema: {
				description: z.string().describe('What the picture should show, in any language.'),
				style: z.string().optional().describe('Optional ClipCloud style, for example aquarelle, anime, photorealistic-1.'),
				...(local ? FOLDER : {}),
			},
		},
		(args) => {
			const { description, style, save_to } = args as { description: string; style?: string; save_to?: string };
			return say(
				`Make an image with ClipCloud: ${description}\n${style?.trim() ? `Use the ${style.trim()} style.` : 'Pick the style that fits best.'} Write a detailed English prompt for it, then call generate_image. If it is not ready yet, wait with get_image.${saveTo(save_to)}`,
			);
		},
	);

	server.registerPrompt(
		'cover',
		{
			title: 'Cover image',
			description: 'Make a wide cover or header image for an article, a post or a page.',
			argsSchema: {
				topic: z.string().describe('Title or topic of the article or page.'),
				...(local ? FOLDER : {}),
			},
		},
		(args) => {
			const { topic, save_to } = args as { topic: string; save_to?: string };
			return say(
				`Make a wide cover image for: ${topic}\nDescribe a scene that fits the topic (not just the title), with no text or letters in the image. Use a horizontal style such as FullHD-HQ-h or HQ-1280-720-h. Write the prompt in English, then call generate_image and wait with get_image if needed.${saveTo(save_to)}`,
			);
		},
	);

	server.registerPrompt(
		'integrate',
		{
			title: 'Add image generation to my app',
			description: 'Add ClipCloud AI image generation to the code of your app, site or bot.',
			argsSchema: {
				feature: z.string().optional().describe('Optional: what the app should do, for example "a cover image for every new blog post".'),
			},
		},
		({ feature }) =>
			say(
				`Add ClipCloud AI image generation to this project${feature?.trim() ? `: ${feature.trim()}` : ''}.\nFirst look at the project to find its language and structure, then call get_integration_guide with that language and follow it. Ask me about anything that needs my decision, such as the referral soft_id, before you write it into the code.`,
			),
	);

	return server;
}
