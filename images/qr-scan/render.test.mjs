import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.FLX_SCAN_KEY = 'test-key-0123456789';
const { handler } = await import('./server.mjs');
const { imageOpts, pdfOpts, inlineQr, svgWidth, renderImage, renderPdf } = await import('./render.mjs');

const pngSize = (b) => ({ w: b.readUInt32BE(16), h: b.readUInt32BE(20) });

async function server() {
  const s = createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, close: () => s.close() };
}
const post = (url, path, body, key = 'test-key-0123456789') => fetch(url + path, { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(body) });

const PAGE = `<style>.t{border-collapse:collapse;width:100%}.t td{border:1px solid #ccc;padding:4px}</style>
<h1 style="color:#063762">Kurban özeti — Şükrü Öztürk</h1>
<p>Bu cümle satır kaydırmasını denemek için yeterince uzun olmalı: ğüşiöç ĞÜŞİÖÇ, اللهم تقبل منا</p>
<table class="t"><tr><td>1</td><td>Ahmet Yılmaz</td><td>8.500 TL</td></tr></table>`;

test('options are clamped', () => {
  assert.deepEqual([imageOpts({ width: 99999 }).width, imageOpts({ width: 5 }).width, imageOpts({}).width], [4096, 16, 720]);
  assert.equal(imageOpts({ scale: 10 }).scale, 4);
  assert.equal(imageOpts({ format: 'gif' }).format, 'png');
  assert.equal(imageOpts({ svg: '<svg width="1200" height="80"></svg>' }).width, 1200);
  assert.equal(svgWidth('<svg viewBox="0 0 640 100">'), 640);
  assert.equal(pdfOpts({ size: 'A5' }).size, 'a5');
  assert.deepEqual(pdfOpts({ size: { width: 10, height: 99999 } }).size, { width: 72, height: 14400 });
  assert.deepEqual(pdfOpts({ viewport: { width: 1123, height: 794 } }).viewport, { width: 1123, height: 794 });
});

test('the width sets the line wrap: narrower page, taller image', async () => {
  const wide = await renderImage({ html: PAGE, width: 900, scale: 1 });
  const narrow = await renderImage({ html: PAGE, width: 360, scale: 1 });
  assert.equal(pngSize(wide.data).w, 900);
  assert.equal(pngSize(narrow.data).w, 360);
  assert.ok(pngSize(narrow.data).h > pngSize(wide.data).h, 'narrow page wraps into more lines');
  const fixed = await renderImage({ html: PAGE, width: 400, height: 300, scale: 2 });
  assert.deepEqual(pngSize(fixed.data), { w: 800, h: 600 });
});

test('SVG input keeps its own width; jpeg and webp', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="80"><rect width="300" height="80" fill="#063762"/><text x="10" y="50" font-size="24" fill="#fff">Şükrü</text></svg>';
  const png = await renderImage({ svg, scale: 2 });
  assert.deepEqual(pngSize(png.data), { w: 600, h: 160 });
  const jpg = await renderImage({ svg, format: 'jpeg' });
  assert.equal(jpg.data.subarray(0, 2).toString('hex'), 'ffd8');
  const webp = await renderImage({ svg, format: 'webp' });
  assert.equal(webp.data.subarray(8, 12).toString(), 'WEBP');
});

test('data-qr becomes a QR image', async () => {
  const html = await inlineQr('<div data-qr="https://example.org/?a=1&amp;b=2" data-qr-level="H"></div>');
  assert.match(html, /<div [^>]+><img alt="" style="[^"]+" src="data:image\/svg\+xml;base64,/);
});

test('PDF: pages flow, footer counters, single fixed page', async () => {
  const rows = Array.from({ length: 150 }, (_, i) => `<tr><td>${i + 1}</td><td>Satır ${i + 1}</td></tr>`).join('');
  const out = await renderPdf({ html: `<table>${rows}</table>`, size: 'a4', footer: '<div style="text-align:center">Sayfa <span class="pageNumber"></span> / <span class="totalPages"></span></div>' });
  assert.equal(out.data.subarray(0, 5).toString(), '%PDF-');
  const pages = (out.data.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;
  assert.ok(pages >= 3, `pages: ${pages}`);
  const one = await renderPdf({ html: PAGE, viewport: { width: 1123, height: 794 }, title: 'Dua' });
  assert.equal((one.data.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length, 1);
});

test('HTTP: key, errors, image and PDF answers', async () => {
  const s = await server();
  try {
    assert.equal((await post(s.url, '/render/png', { html: PAGE }, 'wrong')).status, 401);
    assert.equal((await post(s.url, '/render/png', {})).status, 400);
    const r = await post(s.url, '/render/png', { html: PAGE, width: 500, scale: 1 });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal(r.headers.get('x-render-width'), '500');
    assert.equal(pngSize(Buffer.from(await r.arrayBuffer())).w, 500);
    const p = await post(s.url, '/render/pdf', { html: PAGE, size: 'a5', landscape: true });
    assert.equal(p.headers.get('content-type'), 'application/pdf');
    const h = await (await fetch(s.url + '/healthz')).json();
    assert.equal(h.service, 'flux-qr-scan');
    assert.deepEqual(h.features, ['scan', 'render.png', 'render.pdf']);
    assert.equal(h.render.done, 2);
  } finally {
    s.close();
  }
});
