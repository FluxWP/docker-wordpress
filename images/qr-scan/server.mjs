// Flux QR Scan: POST a video or photo, get back the QR texts found in it.
//
//   POST /scan   Authorization: Bearer <FLX_SCAN_KEY>
//                body {"url":"https://site/...","mime":"video/mp4"} (Content-Type application/json): the service
//                downloads the file from a short-lived link (preferred: no upload limits on the site), or
//                body = the raw file (Content-Type video/* or image/*)
//                optional reader settings: body.opts (JSON mode) or the X-Scan-Opts header (JSON, raw mode):
//                {"fps":2,"seconds":40,"width":1280,"tryHarder":true,"tryRotate":true,"tryInvert":true,
//                 "tryDownscale":true,"binarizer":"LocalAverage","stopAtFirst":false}; missing keys = env defaults
//                -> 200 {"ok":true,"codes":["#6201362"],"frames":12,"ms":1830,"opts":{...used...}}
//   GET  /healthz -> 200 {"ok":true,"ready":true,"busy":0,"waiting":0,"done":12,...} (status, no key needed)
//
// Runs the same on Docker (ffmpeg from the image, FFMPEG_PATH) and on a plain Node.js host such as
// Hostinger (ffmpeg-static ships the binary). No shell is used; the file goes to a private temp folder
// that is removed after each request.
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';

const require = createRequire(import.meta.url);
const VERSION = '1.1.2';

export const config = {
  port: Number(process.env.PORT || 3000),
  key: process.env.FLX_SCAN_KEY || '',
  maxBytes: Number(process.env.FLX_SCAN_MAX_MB || 100) * 1024 * 1024,
  seconds: Number(process.env.FLX_SCAN_SECONDS || 40), // read only the start of a long video
  fps: Number(process.env.FLX_SCAN_FPS || 2),
  width: Number(process.env.FLX_SCAN_WIDTH || 1280),
  parallel: Math.max(1, Number(process.env.FLX_SCAN_PARALLEL || 1)), // shared hosts: keep 1
  timeoutMs: Number(process.env.FLX_SCAN_TIMEOUT || 90) * 1000,
};

export function ffmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try {
    return require('ffmpeg-static') || 'ffmpeg';
  } catch {
    return 'ffmpeg';
  }
}

let zxing;
async function reader() {
  if (!zxing) {
    zxing = (async () => {
      const mod = await import('zxing-wasm/reader');
      // Load the wasm from node_modules, never from a CDN.
      const wasm = await readFile(require.resolve('zxing-wasm/reader/zxing_reader.wasm'));
      mod.prepareZXingModule({
        overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) },
        fireImmediately: true,
      });
      return mod;
    })();
  }
  return zxing;
}

const BINARIZERS = ['LocalAverage', 'GlobalHistogram', 'FixedThreshold', 'BoolCast'];

/** Reader settings of one request: env defaults, overridden by the caller within safe limits. */
export function readOpts(o = {}) {
  const num = (v, d, lo, hi) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(hi, Math.max(lo, Number(v))) : d);
  const bool = (v, d) => (typeof v === 'boolean' ? v : v === 1 || v === '1' ? true : v === 0 || v === '0' ? false : d);
  o = o && typeof o === 'object' ? o : {};
  return {
    fps: num(o.fps, config.fps, 0.2, 10),
    seconds: Math.round(num(o.seconds, config.seconds, 1, 600)),
    width: Math.round(num(o.width, config.width, 240, 3840)),
    tryHarder: bool(o.tryHarder, true),
    tryRotate: bool(o.tryRotate, true),
    tryInvert: bool(o.tryInvert, true),
    tryDownscale: bool(o.tryDownscale, true),
    binarizer: BINARIZERS.includes(o.binarizer) ? o.binarizer : 'LocalAverage',
    stopAtFirst: bool(o.stopAtFirst, false),
  };
}

/** QR texts in one image file (jpeg/png). */
export async function codesInImage(buf, opts = readOpts()) {
  const { readBarcodes } = await reader();
  const res = await readBarcodes(new Blob([buf]), {
    formats: ['QRCode'],
    tryHarder: opts.tryHarder,
    tryRotate: opts.tryRotate,
    tryInvert: opts.tryInvert,
    tryDownscale: opts.tryDownscale,
    binarizer: opts.binarizer,
    maxNumberOfSymbols: 4,
  });
  return res.filter((r) => r.isValid && r.text).map((r) => r.text);
}

function run(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { if (err.length < 4000) err += d; });
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve() : reject(new Error('ffmpeg: ' + (err.trim().split('\n').pop() || 'exit ' + code))); });
  });
}

/** QR texts in a video or photo: ffmpeg turns it into frames, ZXing reads each one. */
export async function scanFile(buf, mime = '', opts = readOpts()) {
  const dir = await mkdtemp(join(tmpdir(), 'flx-scan-'));
  try {
    const src = join(dir, 'in');
    await writeFile(src, buf);
    const isImage = /^image\//.test(mime);
    if (isImage && /^image\/(jpeg|png)$/.test(mime)) {
      const codes = await codesInImage(buf, opts).catch(() => []);
      if (codes.length) return { codes: [...new Set(codes)], frames: 1, opts };
    }
    const vf = isImage ? `scale='min(${opts.width},iw)':-2` : `fps=${opts.fps},scale='min(${opts.width},iw)':-2`;
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y'];
    if (!isImage) args.push('-t', String(opts.seconds));
    args.push('-i', src, '-vf', vf, '-q:v', '3');
    if (isImage) args.push('-frames:v', '1');
    args.push(join(dir, 'f%04d.jpg'));
    await run(ffmpegPath(), args, config.timeoutMs);
    const frames = (await readdir(dir)).filter((f) => f.endsWith('.jpg')).sort();
    const codes = new Set();
    for (const f of frames) {
      // Every frame: a partner may show several prayer PDFs (several shares) in one video.
      for (const c of await codesInImage(await readFile(join(dir, f)), opts).catch(() => [])) codes.add(c);
      if (opts.stopAtFirst && codes.size) break;
    }
    return { codes: [...codes], frames: frames.length, opts };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Downloads a file from a link (http/https only), at most config.maxBytes. */
export async function download(link) {
  const u = new URL(link);
  if (!/^https?:$/.test(u.protocol)) throw new Error('url');
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 60000);
  try {
    const r = await fetch(u, { signal: ac.signal, redirect: 'follow' });
    if (!r.ok || !r.body) throw new Error('download: HTTP ' + r.status);
    const ct = String(r.headers.get('content-type') || '').toLowerCase();
    // A CDN or firewall in front of the site may answer the link with a page instead of the file.
    if (/^(text\/|application\/(json|xml|xhtml))/.test(ct)) throw new Error('download: got ' + ct.split(';')[0] + ' instead of the file (CDN or firewall in front of the site?)');
    if (Number(r.headers.get('content-length') || 0) > config.maxBytes) throw new Error('too_large');
    const parts = [];
    let size = 0;
    for await (const c of r.body) {
      size += c.length;
      if (size > config.maxBytes) throw new Error('too_large');
      parts.push(c);
    }
    return { buf: Buffer.concat(parts), mime: String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() };
  } finally {
    clearTimeout(t);
  }
}

function keyOk(header) {
  if (!config.key) return false; // no key, no service
  const got = Buffer.from(String(header || '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(config.key);
  return got.length === want.length && timingSafeEqual(got, want);
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

let busy = 0;
let done = 0;
let failed = 0;
const waiting = [];
async function slot(fn) {
  if (busy >= config.parallel) await new Promise((r) => waiting.push(r));
  busy++;
  try {
    return await fn();
  } finally {
    busy--;
    waiting.shift()?.();
  }
}

export function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/') {
    // The bare address shows only a note; status and counters are on /healthz.
    return send(res, 200, { ok: true, message: 'Flux QR Scan is an API, not a web page. Status: GET /healthz. Read a file: POST /scan with the key.' });
  }
  if (req.method === 'GET' && url.pathname === '/healthz') {
    return send(res, 200, { ok: true, service: 'flux-qr-scan', version: VERSION, ready: !!config.key, busy, waiting: waiting.length, parallel: config.parallel, done, failed, maxMb: config.maxBytes / 1048576, defaults: readOpts() });
  }
  if (url.pathname !== '/scan') return send(res, 404, { ok: false, error: 'not_found' });
  if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' });
  if (!keyOk(req.headers.authorization)) return send(res, 401, { ok: false, error: 'key' });
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const json = type === 'application/json';
  if (!json && !/^(video|image)\//.test(type)) return send(res, 415, { ok: false, error: 'type' });
  const len = Number(req.headers['content-length'] || 0);
  if (len > (json ? 65536 : config.maxBytes)) return send(res, 413, { ok: false, error: 'too_large' });
  const chunks = [];
  let size = 0;
  let over = false;
  req.on('data', (c) => {
    size += c.length;
    if (size > (json ? 65536 : config.maxBytes)) { over = true; req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', async () => {
    if (over) return;
    const t0 = Date.now();
    try {
      let buf = Buffer.concat(chunks);
      let mime = type;
      let raw = {};
      try { raw = JSON.parse(String(req.headers['x-scan-opts'] || '{}')); } catch { raw = {}; }
      if (json) {
        let body;
        try { body = JSON.parse(buf.toString('utf8')); } catch { return send(res, 400, { ok: false, error: 'json' }); }
        if (!body || typeof body.url !== 'string') return send(res, 400, { ok: false, error: 'url' });
        if (body.opts && typeof body.opts === 'object') raw = body.opts;
        let got;
        try { got = await download(body.url); } catch (e) {
          failed++;
          return send(res, 502, { ok: false, error: e?.message === 'too_large' ? 'too_large' : 'download', message: String(e?.message || e).slice(0, 300) });
        }
        buf = got.buf;
        mime = /^(video|image)\//.test(String(body.mime || '')) ? String(body.mime) : got.mime;
        if (!/^(video|image)\//.test(mime)) mime = 'video/mp4'; // ffmpeg finds the real format
      }
      const opts = readOpts(raw);
      const out = await slot(() => scanFile(buf, mime, opts));
      done++;
      send(res, 200, { ok: true, ...out, ms: Date.now() - t0 });
    } catch (e) {
      failed++;
      send(res, 422, { ok: false, error: 'scan', message: String(e?.message || e).slice(0, 300) });
    }
  });
  req.on('close', () => { if (over && !res.headersSent) send(res, 413, { ok: false, error: 'too_large' }); });
}

/** Removes temp folders a crashed or killed request left behind (older than one hour). */
export async function sweep(maxAgeMs = 3600000) {
  const base = tmpdir();
  for (const name of await readdir(base).catch(() => [])) {
    if (!name.startsWith('flx-scan-')) continue;
    const p = join(base, name);
    const st = await stat(p).catch(() => null);
    if (st && Date.now() - st.mtimeMs > maxAgeMs) await rm(p, { recursive: true, force: true }).catch(() => {});
  }
}

/** Starts the server. Called by app.js (any launcher: node, npm start, Hostinger/Passenger, Docker). */
export function start() {
  void sweep(0);
  setInterval(() => void sweep(), 3600000).unref();
  if (!config.key) console.warn('FLX_SCAN_KEY is empty: /scan answers 401 until it is set.');
  const server = createServer(handler);
  server.listen(config.port, () => console.log(`flux-qr-scan on :${config.port}`));
  return server;
}
