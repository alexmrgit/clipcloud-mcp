// Manual check against the real ClipCloud API. Needs CLIPCLOUD_API_KEY in the environment. Uses one cheap image.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const c = new Client({ name: 'live', version: '1' });
await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(here, '..', 'dist', 'index.js')], env: { ...process.env }, stderr: 'inherit' }));
const show = (r) => r.content.map((x) => (x.type === 'text' ? x.text : `[${x.type} ${x.mimeType} ${Math.round(x.data.length * 0.75 / 1024)} KB]`)).join('\n') + (r.isError ? '\n(isError)' : '');
console.log('--- balance\n' + show(await c.callTool({ name: 'get_balance', arguments: {} })));
const s = await c.callTool({ name: 'list_styles', arguments: {} });
console.log('--- styles\n' + show(s).split('\n').slice(0, 6).join('\n') + '\n...');
let r = await c.callTool({ name: 'generate_image', arguments: { prompt: 'A red fox in a snowy forest, morning light', style: 'lowquality', wait_seconds: 50 } }, undefined, { timeout: 120000 });
console.log('--- generate\n' + show(r));
const id = show(r).match(/creation_id: (\S+)/)?.[1];
if (id && !/Done/.test(show(r))) {
  r = await c.callTool({ name: 'get_image', arguments: { creation_id: id, wait_seconds: 240 } }, undefined, { timeout: 300000 });
  console.log('--- get_image\n' + show(r));
}
await c.close();
