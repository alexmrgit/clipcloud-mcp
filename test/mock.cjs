// Stand-in for the ClipCloud API, with response shapes from its docs.
// Env: MOCK_PORT, MOCK_POLLS (status checks until a job is done, default 2),
// MOCK_ALL_STYLES=1 (all 35 styles), MOCK_NO_BALANCE=1 (every generation fails for lack of balance).
// Prompt words: nobalance, blocked, partly, post502 (start answers 502), flaky (first check 503),
// weird (first check is an unexpected answer), lost (checks answer 500), slow (40 more checks).
const http = require('http');
const PORT = Number(process.env.MOCK_PORT || 8765);
const POLLS = Number(process.env.MOCK_POLLS || 2);
const ALL = ['lowquality', 'standard-512', 'standard', 'smallHQ', 'HD-HQ', 'FullHD-HQ-h', 'FullHD-HQ-v', 'standard-2',
  'standard-2-FullHD', 'photorealistic-1', 'photo-horizontal', 'photo-portrait', 'anime', 'graffiti', 'illustration', 'oldphoto',
  'baroque', 'aquarelle', 'pixel-art', 'pop-art', 'pop-art-512', 'neon-lines', 'neon-noir', 'tilt-shift', 'HQ-4K-h', 'HQ-768-512-h',
  'HQ-832-448-h', 'HQ-832-640-h', 'HQ-1024-640-h', 'HQ-1200-640-h', 'HQ-1280-720-h', 'HQ-1920-1024-h', 'HQ-512-768-v',
  'HQ-640-1024-v', 'HQ-1024-1920-v'];
const STYLES = process.env.MOCK_ALL_STYLES ? ALL : ['standard', 'lowquality'];
const jobs = {};
let n = 0;
const IMAGE = Buffer.from('RIFF0000WEBPVP8 fake');
let lastAgent = '';

http.createServer((req, res) => {
  const send = (code, obj, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type });
    res.end(type === 'application/json' ? JSON.stringify(obj) : obj);
  };
  if (req.url === '/__agent') return send(200, { agent: lastAgent });
  if (!req.url.startsWith('/images/')) lastAgent = req.headers['user-agent'] || '';
  if (!req.url.startsWith('/images/') && !/^Bearer clip-good(-\d+)?$/.test(req.headers.authorization || '')) return send(401, { success: false, message: 'Invalid API Key' });
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/images/')) return send(200, IMAGE, 'image/webp');
    if (u.pathname === '/api/users/mybalance') return send(200, { success: true, balance: 431.9, free_balance: 25 });
    if (u.pathname === '/api/styles') return send(200, { success: true, styles: STYLES.map((name) => ({ isFree: true, name, width: name.includes('512') || name === 'lowquality' ? 512 : 1024, height: name === 'lowquality' ? 512 : 1024 })) });
    if (u.pathname === '/api/creation' && req.method === 'POST') {
      if (req.headers['content-type'] !== 'application/json') return send(415, {});
      const b = JSON.parse(body);
      if (!String(b.prompt ?? '').trim()) return send(400, { success: false, message: 'Invalid request data', errors: { prompt: ['The prompt field is required.'] } });
      if (!STYLES.includes(b.styleName)) return send(400, { success: false, message: `Style name '${b.styleName}' is invalid` });
      if (b.check_cost) return send(200, { success: true, cost: Math.round(0.7 * (b.count || 1) * 10) / 10 });
      if (process.env.MOCK_NO_BALANCE || String(b.prompt).includes('nobalance')) return send(400, { success: false, message: 'Not enough free generations left.' });
      if (String(b.prompt).includes('post502')) return send(502, '<html>Bad Gateway</html>', 'text/html');
      const id = `${String(++n).padStart(8, '0')}-abcd-ef12-3456-7890abcdef12`;
      jobs[id] = { polls: 0, count: b.count || 1, prompt: b.prompt };
      return send(200, { success: true, creation_id: id });
    }
    const m = u.pathname.match(/^\/api\/creation\/(.+)$/);
    if (m) {
      if (!/^[0-9a-f-]{36}$/.test(m[1])) return send(400, { success: false, message: 'Invalid request data', errors: { creation_id: [`The value '${m[1]}' is not valid.`] } });
      const j = jobs[m[1]];
      if (!j) return send(500, { success: false, message: 'Object reference not set to an instance of an object.' });
      j.polls++;
      if (j.prompt.includes('lost')) return send(500, { success: false, message: 'Object reference not set to an instance of an object.' });
      if (j.prompt.includes('flaky') && j.polls === 1) return send(503, '<html>Service Unavailable</html>', 'text/html');
      if (j.prompt.includes('weird') && j.polls === 1) return send(200, { success: true });
      if (j.polls < POLLS + (/flaky|weird/.test(j.prompt) ? 1 : 0) + (j.prompt.includes('slow') ? 40 : 0)) return send(200, { success: true, message: 'In progress', status: 'in_progress', creation_id: m[1] });
      if (j.prompt.includes('blocked')) return send(200, { success: false, message: 'Error! All images was censored.', censored: j.count });
      const ok = j.prompt.includes('partly') ? j.count - 1 : j.count;
      return send(200, {
        success: true, message: 'Images processed succesfully', creation_id: m[1], censored: j.count - ok, cost: Math.round(0.2 * ok * 10) / 10,
        results: Array.from({ length: ok }, (_, k) => `http://127.0.0.1:${PORT}/images/${m[1]}-${k}.webp`),
      });
    }
    send(404, 'Error 404');
  });
}).listen(PORT);
