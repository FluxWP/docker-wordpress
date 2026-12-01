import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.FLX_SCAN_KEY = 'test-key-0123456789';
const { handler, ffmpegPath, scanFile } = await import('./server.mjs');
const require = createRequire(import.meta.url);

// Fixture: a page with two QR codes (#6201362) turned into a short, rotated, noisy video.
const { prepareZXingModule, writeBarcode } = await import('zxing-wasm/writer');
const wasm = readFileSync(require.resolve('zxing-wasm/writer/zxing_writer.wasm'));
prepareZXingModule({ overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) }, fireImmediately: true });
const dir = mkdtempSync(join(tmpdir(), 'flx-scan-test-'));
const qr = await writeBarcode('#6201362', { format: 'QRCode', scale: 6 });
writeFileSync(join(dir, 'qr.png'), Buffer.from(await qr.image.arrayBuffer()));
const ff = (args) => assert.equal(spawnSync(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', ...args]).status, 0);
ff(['-f', 'lavfi', '-i', 'color=white:s=1280x720', '-i', join(dir, 'qr.png'), '-filter_complex', '[0][1]overlay=80:420', '-frames:v', '1', join(dir, 'page.png')]);
ff(['-loop', '1', '-i', join(dir, 'page.png'), '-t', '3', '-vf', 'rotate=0.06*sin(t):fillcolor=gray,noise=alls=10:allf=t,format=yuv420p', '-r', '25', '-c:v', 'libx264', '-crf', '30', join(dir, 'clip.mp4')]);
const video = readFileSync(join(dir, 'clip.mp4'));
const photo = readFileSync(join(dir, 'page.png'));

async function server() {
  const s = createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, close: () => s.close() };
}

test('reads the code from a video', async () => {
  const out = await scanFile(video, 'video/mp4');
  assert.deepEqual(out.codes, ['#6201362']);
  assert.ok(out.frames >= 5);
});

test('reader settings: clamped, and used for the frames', async () => {
  const { readOpts } = await import('./server.mjs');
  const o = readOpts({ fps: 99, seconds: -3, width: 'x', binarizer: 'nope', tryRotate: 0, stopAtFirst: '1' });
  assert.equal(o.fps, 10);
  assert.equal(o.seconds, 1);
  assert.equal(o.binarizer, 'LocalAverage');
  assert.equal(o.tryRotate, false);
  assert.equal(o.stopAtFirst, true);
  const out = await scanFile(video, 'video/mp4', readOpts({ fps: 1, stopAtFirst: true }));
  assert.deepEqual(out.codes, ['#6201362']);
  assert.equal(out.opts.fps, 1);
  const slow = await scanFile(video, 'video/mp4', readOpts({ fps: 1 }));
  assert.ok(out.frames <= slow.frames);
});

test('reads the code from a photo', async () => {
  assert.deepEqual((await scanFile(photo, 'image/png')).codes, ['#6201362']);
});

test('POST /scan needs the key and a media type', async () => {
  const s = await server();
  try {
    let r = await fetch(s.url + '/scan', { method: 'POST', body: video, headers: { 'content-type': 'video/mp4' } });
    assert.equal(r.status, 401);
    r = await fetch(s.url + '/scan', { method: 'POST', body: 'x', headers: { authorization: 'Bearer test-key-0123456789', 'content-type': 'text/plain' } });
    assert.equal(r.status, 415);
    r = await fetch(s.url + '/scan', { method: 'POST', body: video, headers: { authorization: 'Bearer test-key-0123456789', 'content-type': 'video/mp4' } });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).codes, ['#6201362']);
    // Link mode: the service downloads the file from a short-lived URL.
    const files = createServer((q, a) => { if (q.url === '/v.mp4') { a.writeHead(200, { 'content-type': 'video/mp4' }); a.end(video); } else { a.writeHead(404); a.end(); } });
    await new Promise((ok) => files.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${files.address().port}`;
    try {
      r = await fetch(s.url + '/scan', { method: 'POST', body: JSON.stringify({ url: base + '/v.mp4' }), headers: { authorization: 'Bearer test-key-0123456789', 'content-type': 'application/json' } });
      assert.equal(r.status, 200);
      assert.deepEqual((await r.json()).codes, ['#6201362']);
      r = await fetch(s.url + '/scan', { method: 'POST', body: JSON.stringify({ url: base + '/missing' }), headers: { authorization: 'Bearer test-key-0123456789', 'content-type': 'application/json' } });
      assert.equal(r.status, 502);
      r = await fetch(s.url + '/scan', { method: 'POST', body: JSON.stringify({ url: 'file:///etc/passwd' }), headers: { authorization: 'Bearer test-key-0123456789', 'content-type': 'application/json' } });
      assert.equal(r.status, 502);
    } finally {
      files.close();
    }
    r = await fetch(s.url + '/healthz');
    assert.equal((await r.json()).ok, true);
  } finally {
    s.close();
  }
});

test('bare address answers only a note', async () => {
  const s = await server();
  try {
    const r = await fetch(s.url + '/');
    const j = await r.json();
    assert.equal(r.status, 200);
    assert.equal(j.version, undefined);
    assert.equal(j.done, undefined);
    const h = await (await fetch(s.url + '/healthz')).json();
    assert.equal(h.service, 'flux-qr-scan');
  } finally {
    s.close();
  }
});

test('phone-style clip (edit list, cover art) still gives the code', async () => {
  ff(['-f', 'lavfi', '-i', 'color=red:s=160x120', '-frames:v', '1', join(dir, 'cover.png')]);
  ff(['-ss', '0.7', '-i', join(dir, 'clip.mp4'), '-i', join(dir, 'cover.png'), '-map', '0', '-map', '1', '-c', 'copy', '-c:v:1', 'png', '-disposition:v:1', 'attached_pic', join(dir, 'phone.mp4')]);
  const out = await scanFile(readFileSync(join(dir, 'phone.mp4')), 'video/mp4');
  assert.deepEqual(out.codes, ['#6201362']);
});

test('unreadable file: the error says what ffmpeg saw', async () => {
  await assert.rejects(scanFile(Buffer.from('not a video at all'), 'video/mp4'), (e) => /ffmpeg/.test(e.message) && /KB/.test(e.message));
});
