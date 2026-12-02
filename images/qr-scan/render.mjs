// Flux Utilities: HTML or SVG to PNG / JPEG / WebP and to PDF, without a browser.
//
// Takumi (Rust layout engine with Chromium's text and inline layout, block/flex/grid/table, CSS from
// <style> and style="") draws the page. Images: the native @takumi-rs/core addon. PDF: takumi-pdf
// (WebAssembly), vector with selectable text, pages flow automatically. No JavaScript runs in the page,
// nothing is fetched from the network: images and extra fonts come in the request (`files`).
//
// Fonts: Figtree (sans, the default), Caveat (handwriting) and Noto Naskh Arabic, Latin + Latin Extended
// (Turkish, Latvian ...), loaded once at the first render. Any text no font covers is left blank in the
// PDF instead of failing the request.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const renderConfig = {
  parallel: Math.max(1, Number(process.env.FLX_RENDER_PARALLEL || 2)),
  timeoutMs: Number(process.env.FLX_RENDER_TIMEOUT || 30) * 1000,
  maxBytes: Number(process.env.FLX_RENDER_MAX_MB || 25) * 1024 * 1024, // JSON body (HTML + files as base64)
};

// Rayon (Takumi's worker pool) starts one thread per CPU; shared hosts cap threads per account.
if (!process.env.RAYON_NUM_THREADS) process.env.RAYON_NUM_THREADS = String(Math.max(1, Math.min(16, Number(process.env.FLX_RENDER_THREADS || 2))));

// [family, package, file, style, weight]. Named here: a variable file calls itself "Figtree Light".
const FONT_FILES = [
  ['Figtree', '@fontsource-variable/figtree', 'figtree-latin-wght-normal.woff2', 'normal'],
  ['Figtree', '@fontsource-variable/figtree', 'figtree-latin-ext-wght-normal.woff2', 'normal'],
  ['Figtree', '@fontsource-variable/figtree', 'figtree-latin-wght-italic.woff2', 'italic'],
  ['Figtree', '@fontsource-variable/figtree', 'figtree-latin-ext-wght-italic.woff2', 'italic'],
  ['Noto Naskh Arabic', '@fontsource/noto-naskh-arabic', 'noto-naskh-arabic-arabic-400-normal.woff2', 'normal', 400],
  ['Noto Naskh Arabic', '@fontsource/noto-naskh-arabic', 'noto-naskh-arabic-arabic-700-normal.woff2', 'normal', 700],
  ['Caveat', '@fontsource-variable/caveat', 'caveat-latin-wght-normal.woff2', 'normal'],
  ['Caveat', '@fontsource-variable/caveat', 'caveat-latin-ext-wght-normal.woff2', 'normal'],
];

let fontBytes;
function baseFonts() {
  fontBytes ??= Promise.all(FONT_FILES.map(async ([name, pkg, file, style, weight]) => ({
    name, style, ...(weight ? { weight } : {}), data: await readFile(require.resolve(`${pkg}/files/${file}`)),
  })));
  return fontBytes;
}

let imgRenderer;
function images() {
  imgRenderer ??= (async () => {
    const { Renderer } = await import('@takumi-rs/core');
    const r = new Renderer();
    for (const f of await baseFonts()) await r.registerFont(f);
    return r;
  })().catch((e) => { imgRenderer = undefined; throw e; });
  return imgRenderer;
}

let pdfRenderer;
function pdfs() {
  pdfRenderer ??= (async () => {
    const { PdfRenderer } = await import('takumi-pdf');
    const r = new PdfRenderer();
    for (const f of await baseFonts()) await r.registerFont(f);
    return r;
  })().catch((e) => { pdfRenderer = undefined; throw e; });
  return pdfRenderer;
}

/** Loads the engines and fonts ahead of the first request (called at start, errors only logged). */
export async function warmUp() {
  await Promise.all([images(), pdfs()]);
}

const num = (v, d, lo, hi) => (v !== null && v !== '' && v !== undefined && Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const FORMATS = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };
const PAGE_SIZES = ['a3', 'a4', 'a5', 'b4', 'b5', 'letter', 'legal', 'ledger'];

/** Base CSS: no page margin, Figtree first, Arabic and handwriting next; the caller's CSS comes after. */
function baseCss(o) {
  return 'html,body{margin:0;padding:0}'
    + `body{font-family:Figtree,'Noto Naskh Arabic',Caveat,sans-serif;font-size:16px;line-height:1.45;color:${o.color};background:${o.background}}`
    + '*,*::before,*::after{box-sizing:border-box}';
}

/**
 * Request files: name => base64 (or {data, mime}). Images are looked up by `src` (<img src="logo.png">,
 * url(logo.png)); fonts (woff2/woff/ttf/otf) are registered under their own family name.
 */
function readFiles(files) {
  const imgs = [];
  const fonts = [];
  let total = 0;
  for (const [name, v] of Object.entries(files && typeof files === 'object' ? files : {}).slice(0, 40)) {
    const b64 = typeof v === 'string' ? v : v && typeof v.data === 'string' ? v.data : '';
    if (!b64) continue;
    const data = Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64');
    total += data.length;
    if (total > renderConfig.maxBytes) throw Object.assign(new Error('files too large'), { status: 413 });
    const mime = String((v && v.mime) || '').toLowerCase();
    if (/^font\//.test(mime) || /\.(woff2?|ttf|otf)$/i.test(name)) fonts.push(data);
    else imgs.push({ src: name, data });
  }
  return { imgs, fonts };
}

async function useFonts(r, fonts) {
  for (const f of fonts) {
    const key = 'f' + createHash('sha1').update(f).digest('hex');
    // Same file again (every request of a site sends its brand font): registered once.
    if (typeof r.cachedFonts === 'function' && r.cachedFonts(key, true)) continue;
    if (typeof r.cacheFont === 'function') await r.cacheFont(f, key);
    else await r.registerFont(f);
  }
}

/**
 * Turns `data-qr="text"` elements into a QR image (pages have no JavaScript here). Options:
 * data-qr-level (L/M/Q/H, default M), data-qr-color (default #111).
 */
export async function inlineQr(html) {
  if (!/\sdata-qr\s*=/.test(html)) return html;
  const QR = (await import('qrcode')).default;
  const re = /<([a-z][a-z0-9-]*)((?:\s[^>]*?)?\sdata-qr\s*=\s*("([^"]*)"|'([^']*)')[^>]*)>/gi;
  const out = [];
  let last = 0;
  for (const m of html.matchAll(re)) {
    const attrs = m[2];
    const text = (m[4] ?? m[5] ?? '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    const level = (/\sdata-qr-level\s*=\s*["']?([LMQH])/i.exec(attrs)?.[1] || 'M').toUpperCase();
    const color = /\sdata-qr-color\s*=\s*["']?(#[0-9a-f]{3,8})/i.exec(attrs)?.[1] || '#111111';
    let img = '';
    try {
      const svg = await QR.toString(text, { type: 'svg', margin: 0, errorCorrectionLevel: level, color: { dark: color, light: '#ffffff' } });
      img = `<img alt="" style="display:block;width:100%;height:auto" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">`;
    } catch { img = ''; }
    out.push(html.slice(last, m.index + m[0].length), img);
    last = m.index + m[0].length;
  }
  out.push(html.slice(last));
  return out.join('');
}

/** A full HTML document from a fragment, an SVG or a document; scripts are dropped (they never run). */
export async function document(input, o) {
  let html = typeof input.svg === 'string' && input.svg.trim() ? input.svg.trim().replace(/^<\?xml[^>]*>\s*/i, '') : String(input.html || '');
  html = html.replace(/<script\b[\s\S]*?<\/script\s*>/gi, '').replace(/<meta[^>]+http-equiv[^>]*>/gi, '');
  html = await inlineQr(html);
  const isSvg = typeof input.svg === 'string' && !!input.svg.trim();
  // An SVG alone is a block: no line box under it, the image is exactly its height.
  const css = `<style>${baseCss(o)}${isSvg ? 'body>svg{display:block}' : ''}</style>` + (typeof input.css === 'string' && input.css ? `<style>${input.css.replace(/<\/style/gi, '')}</style>` : '');
  if (/<html[\s>]/i.test(html)) {
    return /<head[^>]*>/i.test(html) ? html.replace(/<head([^>]*)>/i, `<head$1>${css}`) : html.replace(/<html([^>]*)>/i, `<html$1><head>${css}</head>`);
  }
  return `<!doctype html><html lang="${esc(o.lang)}"><head><meta charset="utf-8">${css}</head><body>${html}</body></html>`;
}

/** Width of an <svg> root (width attribute, else the viewBox), for SVG input without a width. */
export function svgWidth(svg) {
  const head = /<svg\b[^>]*>/i.exec(String(svg || ''))?.[0] || '';
  const w = /\swidth\s*=\s*["']?([\d.]+)(px)?["'\s>]/i.exec(head)?.[1];
  if (w) return Number(w);
  const vb = /\sviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)/i.exec(head)?.[1];
  return vb ? Number(vb) : 0;
}

/** Image options of a request, clamped. */
export function imageOpts(o = {}) {
  o = o && typeof o === 'object' ? o : {};
  const svgW = typeof o.svg === 'string' ? svgWidth(o.svg) : 0;
  const format = FORMATS[o.format] ? o.format : 'png';
  return {
    width: Math.round(num(o.width, svgW || 720, 16, 4096)),
    // No height: the image is as tall as the content (up to 16384 px).
    height: o.height ? Math.round(num(o.height, 0, 16, 16384)) : 0,
    scale: num(o.scale, 2, 0.5, 4),
    format,
    quality: Math.round(num(o.quality, 90, 30, 100)),
    background: typeof o.background === 'string' && /^(#[0-9a-f]{3,8}|transparent|[a-z]+)$/i.test(o.background) ? o.background : format === 'png' && o.svg ? 'transparent' : '#ffffff',
    color: typeof o.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(o.color) ? o.color : '#111111',
    lang: typeof o.lang === 'string' && /^[a-z]{2,3}(-[a-z0-9]+)?$/i.test(o.lang) ? o.lang : 'tr',
  };
}

/** PDF options of a request, clamped. */
export function pdfOpts(o = {}) {
  o = o && typeof o === 'object' ? o : {};
  const base = imageOpts({ ...o, format: 'png' });
  const vp = o.viewport && typeof o.viewport === 'object' ? o.viewport : null;
  let size = 'a4';
  if (typeof o.size === 'string' && PAGE_SIZES.includes(o.size.toLowerCase())) size = o.size.toLowerCase();
  else if (o.size && typeof o.size === 'object') size = { width: Math.round(num(o.size.width, 794, 72, 14400)), height: Math.round(num(o.size.height, 1123, 72, 14400)) };
  const side = (v) => (v === 'auto' ? 'auto' : num(v, 'auto', 0, 400));
  let margin = 'auto';
  if (o.margin !== undefined && o.margin !== null && o.margin !== '') {
    margin = typeof o.margin === 'object' ? { top: side(o.margin.top), right: side(o.margin.right), bottom: side(o.margin.bottom), left: side(o.margin.left) } : side(o.margin);
  }
  return {
    ...base,
    background: typeof o.background === 'string' && /^(#[0-9a-f]{3,8}|transparent)$/i.test(o.background) ? o.background : 'transparent',
    // Single page of a fixed size (certificate, ticket, prayer card); no height = as tall as the content.
    viewport: vp ? { width: Math.round(num(vp.width, 794, 16, 14400)), ...(vp.height ? { height: Math.round(num(vp.height, 1123, 16, 14400)) } : {}) } : null,
    size,
    landscape: o.landscape === true || o.landscape === 1 || o.landscape === '1',
    margin,
    header: typeof o.header === 'string' && o.header.trim() ? o.header : '',
    footer: typeof o.footer === 'string' && o.footer.trim() ? o.footer : '',
    title: typeof o.title === 'string' ? o.title.slice(0, 200) : '',
  };
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('render timeout'), { status: 504 })), ms).unref())]);

/** HTML or SVG to an image. -> { data: Buffer, mime, width, height } */
export async function renderImage(input) {
  const o = imageOpts(input);
  const { imgs, fonts } = readFiles(input.files);
  const r = await images();
  await useFonts(r, fonts);
  const doc = await document(input, o);
  // Takumi's width/height are output pixels; the page itself is laid out at width CSS px (line wrap).
  const opts = { width: Math.round(o.width * o.scale), format: o.format, devicePixelRatio: o.scale, images: imgs, lang: o.lang };
  if (o.height) opts.height = Math.round(o.height * o.scale);
  if (o.format !== 'png') opts.quality = o.quality;
  const ac = new AbortController();
  try {
    const data = await withTimeout(r.render(doc, opts, ac.signal), renderConfig.timeoutMs);
    return { data: Buffer.from(data), mime: FORMATS[o.format], opts: o };
  } finally {
    ac.abort();
  }
}

/** HTML to a PDF (pages flow, or one fixed page with `viewport`). -> { data: Buffer, mime } */
export async function renderPdf(input) {
  const o = pdfOpts(input);
  const { imgs, fonts } = readFiles(input.files);
  const r = await pdfs();
  await useFonts(r, fonts);
  const doc = await document(input, o);
  const opts = { images: imgs, lang: o.lang, uncoveredText: 'blank' };
  if (o.viewport) opts.viewport = o.viewport;
  else {
    opts.size = o.size;
    opts.landscape = o.landscape;
    opts.margin = o.margin;
    const band = (h) => `<div style="width:100%;font-family:Figtree,'Noto Naskh Arabic',sans-serif;font-size:10px;color:#555">${h}</div>`;
    if (o.header) opts.header = band(o.header);
    if (o.footer) opts.footer = band(o.footer);
  }
  if (o.title) opts.metadata = { title: o.title, creator: 'Flux Utilities' };
  const data = await withTimeout(r.render(doc, opts), renderConfig.timeoutMs);
  return { data: Buffer.from(data), mime: 'application/pdf', opts: o };
}
