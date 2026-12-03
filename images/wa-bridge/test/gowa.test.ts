import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { App } from '../src/server.ts';
import { Store, readSettings, type Settings } from '../src/config.ts';
import { GowaBackend } from '../src/gowa/backend.ts';
import { fileNameOf, toRecord } from '../src/gowa/convert.ts';
import { WebhookQueue } from '../src/webhook.ts';
import { oggSeconds, sniffAudio } from '../src/audio.ts';

/* ---------- fake GOWA ---------- */

interface Call {
  method: string;
  path: string;
  device: string;
  body: Record<string, unknown>;
  form: Record<string, string>;
  files: Record<string, { name: string; type: string; size: number }>;
}
const calls: Call[] = [];
let state = 'disconnected';
let hasDevice = false;
const AUTH = 'Basic ' + Buffer.from('flux:gowa-pass-0123456789').toString('base64');
const QR = Buffer.from('PNGQR');

function fakeGowa(): Server {
  return createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url || '/', 'http://x');
    const path = url.pathname;
    const call: Call = { method: req.method || '', path: path + url.search, device: String(req.headers['x-device-id'] || ''), body: {}, form: {}, files: {} };
    const ct = String(req.headers['content-type'] || '');
    if (ct.startsWith('application/json') && raw.length) call.body = JSON.parse(raw.toString());
    if (ct.startsWith('multipart/form-data')) {
      const fd = await new Response(raw, { headers: { 'content-type': ct } }).formData();
      for (const [k, v] of fd.entries()) {
        if (typeof v === 'string') call.form[k] = v;
        else call.files[k] = { name: v.name, type: v.type, size: v.size };
      }
    }
    calls.push(call);
    const json = (code: number, results: unknown, message = 'Success') => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: code < 300 ? 'SUCCESS' : 'ERROR', message, results }));
    };
    if (path.startsWith('/statics/')) {
      if (path === '/statics/qrcode/scan-qr-1.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(QR);
      }
      if (path.startsWith('/statics/media/')) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(Buffer.from('MEDIA:' + path.split('/').pop()));
      }
      return json(404, null, 'not found');
    }
    if (req.headers.authorization !== AUTH) return json(401, null, 'unauthorized');
    const dev = () => ({ id: 'main', state, jid: state === 'logged_in' ? '905300000000:12@s.whatsapp.net' : '', display_name: 'Dernek', phone_number: '' });
    if (path === '/app/info') return json(200, { version: 'v8.5.0' });
    if (path === '/devices/main' && req.method === 'GET') return hasDevice ? json(200, dev()) : json(404, null, 'device not found');
    if (path === '/devices' && req.method === 'POST') {
      hasDevice = true;
      return json(200, { ...dev(), webhook_url: call.body.webhook_url });
    }
    if (path === '/devices/main/webhook') return json(200, { device_id: 'main' });
    if (path === '/devices/main/login') {
      state = 'connected';
      return json(200, { device_id: 'main', qr_link: 'http://localhost:3000/statics/qrcode/scan-qr-1.png', qr_duration: 30 });
    }
    if (path === '/devices/main/login/code') return json(200, { device_id: 'main', pair_code: 'ABCD-EFGH' });
    if (path === '/send/message') {
      if (String(call.body.phone).startsWith('900')) return json(500, null, 'recipient is not on WhatsApp');
      return json(200, { message_id: '3EB0GOWA01', status: 'sent' });
    }
    if (path === '/send/image' || path === '/send/file' || path === '/send/audio' || path === '/send/video') return json(200, { message_id: '3EB0FILE01', status: 'sent' });
    if (path === '/user/check') return json(200, { is_on_whatsapp: !String(url.searchParams.get('phone')).startsWith('900') });
    if (path.startsWith('/message/') && path.endsWith('/download')) return json(200, { file_path: 'statics/media/1752404751-ad9e37ac-c658-4fe5-8d25-ba4a3f4d58fd-dekont.pdf' });
    if (path.startsWith('/message/')) return json(200, { message_id: path.split('/')[2], status: 'ok' });
    if (path === '/send/chat-presence') return json(200, null);
    if (path.startsWith('/chat/') && path.endsWith('/disappearing')) return json(200, { chat_jid: decodeURIComponent(path.split('/')[2]), timer_seconds: call.body.timer_seconds });
    if (path === '/chats') return json(200, { data: [{ jid: '905301112233@s.whatsapp.net', name: 'Ayşe', last_message_time: '2026-12-02T10:00:00Z' }, { jid: '120363001@g.us', name: 'Gönüllüler', last_message_time: '2026-12-02T11:00:00Z' }] });
    if (path.startsWith('/chat/') && path.endsWith('/messages')) {
      return json(200, {
        data: [
          { id: 'H1', chat_jid: '905301112233@s.whatsapp.net', sender_jid: '905301112233@s.whatsapp.net', sender_display_name: 'Ayşe', content: 'eski', timestamp: '2026-12-01T10:00:00Z', is_from_me: false },
          { id: 'H2', chat_jid: '905301112233@s.whatsapp.net', sender_jid: '905300000000@s.whatsapp.net', content: 'cevap', timestamp: '2026-12-01T10:05:00Z', is_from_me: true },
        ],
      });
    }
    if (path === '/user/my/groups') {
      return json(200, {
        data: [
          {
            JID: '120363001@g.us',
            Name: 'Gönüllüler',
            OwnerJID: '905300000000@s.whatsapp.net',
            Topic: 'Kurban gönüllüleri',
            GroupCreated: '2026-01-01T00:00:00Z',
            IsAnnounce: true,
            Participants: [
              { JID: '905300000000@s.whatsapp.net', IsAdmin: true, IsSuperAdmin: true },
              { JID: '2515563687@lid', PhoneNumber: '905301112233@s.whatsapp.net', IsAdmin: false },
            ],
          },
        ],
      });
    }
    return json(404, null, 'not found ' + path);
  });
}

/* ---------- fake WordPress ---------- */

const wp: Array<{ event: string; data: Record<string, any> }> = [];
function fakeWp(): Server {
  return createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    wp.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.end('ok');
  });
}

let gowaSrv: Server, wpSrv: Server, bridge: Server, base: string, dir: string;
const KEY = 'bridge-global-key-0123456789';
const SECRET = 'gowa-hook-secret-0123456789';
let backend: GowaBackend;

before(async () => {
  gowaSrv = fakeGowa().listen(0);
  wpSrv = fakeWp().listen(0);
  dir = mkdtempSync(join(tmpdir(), 'flxg-'));
  const settings: Settings = {
    port: 0,
    backend: 'gowa',
    apiKey: KEY,
    dataDir: dir,
    publicUrl: '',
    upstreamUrl: `http://127.0.0.1:${(gowaSrv.address() as AddressInfo).port}`,
    upstreamKey: 'flux:gowa-pass-0123456789',
    selfUrl: 'http://bridge:3000',
    hookSecret: SECRET,
    maxMediaMb: 8,
  };
  backend = new GowaBackend(settings);
  backend.pollMs = 20;
  const app = new App({ settings, store: new Store(dir), hooks: new WebhookQueue({ retryMs: 1, server: 'flx-gowa' }), backend });
  await app.boot();
  bridge = app.listen(0);
  await new Promise((ok) => bridge.once('listening', ok));
  base = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
});

after(() => {
  for (const s of [gowaSrv, wpSrv, bridge]) s.close();
  rmSync(dir, { recursive: true, force: true });
});

const api = async (method: string, path: string, body?: unknown, key = KEY) => {
  const r = await fetch(base + path, { method, headers: { apikey: key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
};

const hook = async (event: string, payload: unknown, secret = SECRET) => {
  const body = JSON.stringify({ event, device_id: '905300000000@s.whatsapp.net', session_id: 'main', timestamp: new Date().toISOString(), payload });
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return fetch(base + '/gowa/events', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body });
};

/** Waits until no WordPress webhook arrived for 40 ms (earlier sends are delivered). */
const settle = async () => {
  let seen = -1;
  while (seen !== wp.length) {
    seen = wp.length;
    await new Promise((ok) => setTimeout(ok, 40));
  }
};

const waitWp = async (n: number) => {
  for (let i = 0; i < 300 && wp.length < n; i++) await new Promise((ok) => setTimeout(ok, 5));
};
const last = (path: string) => calls.filter((c) => c.path.startsWith(path)).at(-1)!;

test('settings: FLX_BRIDGE_BACKEND=gowa reads the GOWA variables', () => {
  const s = readSettings({ FLX_BRIDGE_BACKEND: 'gowa', FLX_BRIDGE_KEY: 'k', GOWA_BASIC_AUTH: 'a:b', GOWA_WEBHOOK_SECRET: 'w', OPENWA_API_KEY: 'x' });
  assert.equal(s.backend, 'gowa');
  assert.equal(s.upstreamUrl, 'http://gowa:3000');
  assert.equal(s.upstreamKey, 'a:b');
  assert.equal(s.hookSecret, 'w');
  assert.equal(readSettings({ FLX_OPENWA_KEY: 'old' }).apiKey, 'old');
});

test('connect creates the GOWA device with its webhook and returns the QR as a data URL', async () => {
  const r = await api('GET', '/instance/connect/main');
  assert.equal(r.status, 200);
  assert.equal(r.json.base64, 'data:image/png;base64,' + QR.toString('base64'));
  const dev = calls.find((c) => c.path === '/devices' && c.method === 'POST')!;
  assert.equal(dev.body.device_id, 'main');
  assert.equal(dev.body.webhook_url, 'http://bridge:3000/gowa/events');
  assert.equal(dev.body.webhook_secret, SECRET);
  assert.match(String(dev.body.webhook_events), /message\.ack/);
  const st = await api('GET', '/instance/connectionState/main');
  assert.equal(st.json.instance.state, 'connecting');
});

test('pairing code with a number', async () => {
  const r = await api('GET', '/instance/connect/main?number=905300000000');
  assert.equal(r.json.pairingCode, 'ABCD-EFGH');
  assert.match(last('/devices/main/login/code').path, /phone=905300000000/);
});

test('webhook/set stores the WordPress webhook and re-points the device webhook', async () => {
  const url = `http://127.0.0.1:${(wpSrv.address() as AddressInfo).port}/wp-json/flxc/v1/webhook`;
  const r = await api('POST', '/webhook/set/main', { webhook: { enabled: true, url, events: [], base64: true } });
  assert.equal(r.json.url, url);
  assert.equal(last('/devices/main/webhook').method, 'PATCH');
});

test('a bad signature is refused', async () => {
  const r = await hook('message', { id: 'X', chat_id: '905301112233@s.whatsapp.net', body: 'x' }, 'wrong-secret-0000000000');
  assert.equal(r.status, 401);
});

test('the login watch reports connection.update open after the scan', async () => {
  const n = wp.length;
  state = 'logged_in';
  for (let i = 0; i < 200 && !wp.slice(n).some((e) => e.event === 'connection.update'); i++) await new Promise((ok) => setTimeout(ok, 10));
  const ev = wp.slice(n).find((e) => e.event === 'connection.update')!;
  assert.equal(ev.data.state, 'open');
  assert.equal(ev.data.wuid, '905300000000@s.whatsapp.net');
  const rows = await api('GET', '/instance/fetchInstances');
  assert.equal(rows.json[0].integration, 'WHATSAPP-GOWA');
  assert.equal(rows.json[0].ownerJid, '905300000000@s.whatsapp.net');
});

test('sendText answers with an Evolution record and emits send.message', async () => {
  const n = wp.length;
  const r = await api('POST', '/message/sendText/main', { number: '+90 530 111 22 33', text: 'Merhaba', mentioned: ['905301112244'], quoted: { key: { id: 'IN0' } } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.key, { remoteJid: '905301112233@s.whatsapp.net', fromMe: true, id: '3EB0GOWA01' });
  assert.equal(r.json.source, 'flx-gowa');
  const c = last('/send/message');
  assert.equal(c.device, 'main');
  assert.equal(c.body.phone, '905301112233@s.whatsapp.net');
  assert.equal(c.body.reply_message_id, 'IN0');
  assert.deepEqual(c.body.mentions, ['905301112244']);
  await waitWp(n + 1);
  assert.equal(wp[n].event, 'send.message');
  assert.equal(wp[n].data.key.id, '3EB0GOWA01');
});

test('number without WhatsApp → Evolution "exists":false error', async () => {
  const r = await api('POST', '/message/sendText/main', { number: '9001234567', text: 'x' });
  assert.equal(r.status, 400);
  assert.match(JSON.stringify(r.json.response.message), /"exists":false/);
});

test('sendMedia: image URL goes as image_url, base64 document is uploaded with its name', async () => {
  const r = await api('POST', '/message/sendMedia/main', { number: '905301112233', mediatype: 'image', media: 'https://site.example/sertifika.png', caption: 'Sertifikanız' });
  assert.equal(r.status, 201);
  let c = last('/send/image');
  assert.equal(c.form.image_url, 'https://site.example/sertifika.png');
  assert.equal(c.form.caption, 'Sertifikanız');
  await api('POST', '/message/sendMedia/main', { number: '905301112233', mediatype: 'document', mimetype: 'application/pdf', media: Buffer.from('%PDF-1.4 test').toString('base64'), fileName: 'makbuz.pdf' });
  c = last('/send/file');
  assert.equal(c.files.file.name, 'makbuz.pdf');
  assert.equal(c.files.file.type, 'application/pdf');
  const ogg = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(60)]);
  await api('POST', '/message/sendWhatsAppAudio/main', { number: '905301112233', audio: 'data:audio/ogg;base64,' + ogg.toString('base64') });
  c = last('/send/audio');
  assert.equal(c.form.ptt, 'true');
  assert.equal(c.files.audio.type, 'audio/ogg');
  // Flux Mail sends the bare base64 (no data: prefix, no type): the type must come from the bytes, not octet-stream.
  const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(40)]);
  await api('POST', '/message/sendWhatsAppAudio/main', { number: '905301112233', audio: mp3.toString('base64') });
  c = last('/send/audio');
  assert.equal(c.files.audio.type, 'audio/mpeg');
  assert.equal(c.files.audio.name, 'audio.mp3');
  // WebM (browser recording) is not on GOWA's list: a clear 415 instead of GOWA's 400.
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(40)]);
  const bad = await api('POST', '/message/sendWhatsAppAudio/main', { number: '905301112233', audio: webm.toString('base64') });
  assert.equal(bad.status, 415);
});

test('audio helpers: Ogg Opus length from the last page, type sniffing', () => {
  const head = Buffer.alloc(64);
  head.write('OggS', 0, 'latin1');
  head.write('OpusHead', 28, 'latin1');
  head.writeUInt16LE(312, 38); // pre-skip
  const last = Buffer.alloc(30);
  last.write('OggS', 0, 'latin1');
  last.writeBigUInt64LE(BigInt(312 + 48000 * 75), 6); // 75 s
  assert.equal(oggSeconds(Buffer.concat([head, last])), 75);
  assert.equal(oggSeconds(Buffer.from('not ogg at all, just text bytes')), 0);
  assert.equal(sniffAudio(Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVE'), Buffer.alloc(8)]))?.mime, 'audio/wav');
  assert.equal(sniffAudio(Buffer.alloc(20)), null);
});

test('incoming text with reply and mentions → extendedTextMessage', async () => {
  await settle();
  const n = wp.length;
  await hook('message', {
    id: 'IN1',
    chat_id: '905301112233@s.whatsapp.net',
    from: '905301112233@s.whatsapp.net',
    from_name: 'Ayşe',
    timestamp: '2026-12-02T10:30:00Z',
    is_from_me: false,
    body: 'Teşekkürler',
    replied_to_id: '3EB0GOWA01',
    quoted_body: 'Merhaba',
    replied_to_sender: '905300000000@s.whatsapp.net',
  });
  await waitWp(n + 1);
  const ev = wp.at(-1)!;
  assert.equal(ev.event, 'messages.upsert');
  assert.equal(ev.data.pushName, 'Ayşe');
  assert.deepEqual(ev.data.key, { remoteJid: '905301112233@s.whatsapp.net', fromMe: false, id: 'IN1' });
  assert.equal(ev.data.messageTimestamp, Date.parse('2026-12-02T10:30:00Z') / 1000);
  assert.equal(ev.data.message.extendedTextMessage.contextInfo.stanzaId, '3EB0GOWA01');
  assert.equal(ev.data.message.extendedTextMessage.contextInfo.participant, '905300000000@s.whatsapp.net');
});

test('incoming document: base64 from /statics, name and mime from the path; group sender is participant', async () => {
  const n = wp.length;
  await hook('message', {
    id: 'DOC1',
    chat_id: '120363001@g.us',
    from: '905301112233@s.whatsapp.net',
    from_name: 'Ayşe',
    timestamp: '2026-12-02T10:31:00Z',
    body: 'Dekont',
    document: { path: 'statics/media/1752404965-ad9e37ac-c658-4fe5-8d25-ba4a3f4d58fd-dekont.pdf', caption: 'Dekont' },
  });
  await waitWp(n + 1);
  const d = wp.at(-1)!.data;
  assert.equal(d.key.participant, '905301112233@s.whatsapp.net');
  assert.equal(d.message.documentMessage.fileName, 'dekont.pdf');
  assert.equal(d.message.documentMessage.mimetype, 'application/pdf');
  assert.match(Buffer.from(d.message.base64, 'base64').toString(), /^MEDIA:1752404965-/);
});

test('ack, revoke, edit, reaction and presence events', async () => {
  const n = wp.length;
  await hook('message.ack', { ids: ['3EB0GOWA01'], chat_id: '905301112233@s.whatsapp.net', from: '905301112233@s.whatsapp.net', receipt_type: 'read' });
  await hook('message.revoked', { id: 'REV', chat_id: '905301112233@s.whatsapp.net', revoked_message_id: 'IN1', revoked_from_me: false, revoked_chat: '905301112233@s.whatsapp.net' });
  await hook('message.edited', { id: 'ED1', chat_id: '905301112233@s.whatsapp.net', from: '905301112233@s.whatsapp.net', is_from_me: false, original_message_id: 'IN1', body: 'Teşekkür ederim' });
  await hook('message.reaction', { id: 'RE1', chat_id: '905301112233@s.whatsapp.net', from: '905301112233@s.whatsapp.net', is_from_me: false, reaction: '👍', reacted_message_id: '3EB0GOWA01' });
  await hook('chat_presence', { from: '905301112233@s.whatsapp.net', chat_id: '905301112233@s.whatsapp.net', state: 'composing', media: 'audio' });
  await waitWp(n + 5);
  const [ack, del, edit, react, pres] = wp.slice(n);
  assert.equal(ack.event, 'messages.update');
  assert.equal(ack.data.status, 'READ');
  assert.equal(ack.data.fromMe, true);
  assert.equal(del.event, 'messages.delete');
  assert.equal(del.data.id, 'IN1');
  assert.equal(edit.data.message.protocolMessage.key.id, 'IN1');
  assert.equal(edit.data.message.protocolMessage.editedMessage.conversation, 'Teşekkür ederim');
  assert.deepEqual(react.data.message.reactionMessage, { key: { remoteJid: '905301112233@s.whatsapp.net', fromMe: true, id: '3EB0GOWA01' }, text: '👍' });
  assert.equal(pres.event, 'presence.update');
  assert.equal(pres.data.presences['905301112233@s.whatsapp.net'].lastKnownPresence, 'recording');
});

test('device.logged_out → connection.update close (401) + logout.instance', async () => {
  const n = wp.length;
  state = 'disconnected';
  await hook('device.logged_out', { code: 401, reason: 'logged out from another device' });
  await waitWp(n + 2);
  const close = wp.slice(n).find((w) => w.event === 'connection.update')!;
  assert.equal(close.data.state, 'close');
  assert.equal(close.data.statusReason, 401);
  assert.equal(wp.at(-1)!.event, 'logout.instance');
  assert.equal(wp.at(-1)!.data.instance, 'main');
  state = 'logged_in';
  await api('GET', '/instance/connectionState/main');
});

test('reaction, edit, delete and read reach the message routes with the chat', async () => {
  await api('POST', '/message/sendReaction/main', { key: { remoteJid: '905301112233@s.whatsapp.net', fromMe: false, id: 'IN1' }, reaction: '❤️' });
  let c = last('/message/IN1/reaction');
  assert.deepEqual(c.body, { phone: '905301112233@s.whatsapp.net', emoji: '❤️' });
  await api('POST', '/chat/updateMessage/main', { number: '905301112233', key: { id: '3EB0GOWA01' }, text: 'Düzeltme' });
  c = last('/message/3EB0GOWA01/update');
  assert.deepEqual(c.body, { phone: '905301112233@s.whatsapp.net', message: 'Düzeltme' });
  const d = await api('DELETE', '/chat/deleteMessageForEveryone/main', { id: '3EB0GOWA01', remoteJid: '905301112233@s.whatsapp.net', fromMe: true });
  assert.equal(d.json.status, 'SUCCESS');
  assert.ok(last('/message/3EB0GOWA01/revoke'));
  await api('POST', '/chat/markMessageAsRead/main', { readMessages: [{ remoteJid: '905301112233@s.whatsapp.net', fromMe: false, id: 'IN1' }] });
  assert.ok(last('/message/IN1/read'));
});

test('updateDisappearing sets the chat timer; a bad value is refused', async () => {
  const r = await api('POST', '/chat/updateDisappearing/main', { number: '905301112233', expiration: 86400 });
  assert.equal(r.status, 201);
  const c = last('/chat/905301112233%40s.whatsapp.net/disappearing');
  assert.deepEqual(c.body, { timer_seconds: 86400 });
  assert.equal((await api('POST', '/chat/updateDisappearing/main', { number: '905301112233', expiration: 3600 })).status, 400);
});

test('getBase64FromMediaMessage downloads through GOWA', async () => {
  const r = await api('POST', '/chat/getBase64FromMediaMessage/main', { message: { key: { id: 'DOC1', remoteJid: '120363001@g.us' } } });
  assert.equal(r.json.fileName, 'dekont.pdf');
  assert.equal(r.json.mimetype, 'application/pdf');
  assert.match(Buffer.from(r.json.base64, 'base64').toString(), /^MEDIA:/);
  assert.match(last('/message/DOC1/download').path, /phone=120363001%40g\.us/);
});

test('findChats, findMessages, whatsappNumbers', async () => {
  const chats = await api('POST', '/chat/findChats/main', {});
  assert.deepEqual(chats.json.map((c: { remoteJid: string }) => c.remoteJid), ['120363001@g.us', '905301112233@s.whatsapp.net']);
  const m = await api('POST', '/chat/findMessages/main', { where: { key: { remoteJid: '905301112233@s.whatsapp.net' } }, offset: 1, page: 1 });
  assert.equal(m.json.messages.total, 2);
  assert.equal(m.json.messages.records[0].message.conversation, 'cevap');
  const nums = await api('POST', '/chat/whatsappNumbers/main', { numbers: ['905301112233', '9001234567'] });
  assert.deepEqual(nums.json.map((x: { exists: boolean }) => x.exists), [true, false]);
});

test('fetchAllGroups in one call, LID participants shown by phone', async () => {
  const before = calls.length;
  const r = await api('GET', '/group/fetchAllGroups/main?getParticipants=true');
  assert.equal(calls.length - before, 1);
  const g = r.json[0];
  assert.equal(g.subject, 'Gönüllüler');
  assert.equal(g.size, 2);
  assert.equal(g.announce, true);
  assert.deepEqual(g.participants, [
    { id: '905300000000@s.whatsapp.net', admin: 'superadmin' },
    { id: '905301112233@s.whatsapp.net', admin: null },
  ]);
});

test('helpers', () => {
  assert.equal(fileNameOf('statics/media/1752404751-ad9e37ac-c658-4fe5-8d25-ba4a3f4d58fd-rapor.pdf'), 'rapor.pdf');
  assert.equal(fileNameOf('statics/media/1752404751-ad9e37ac-c658-4fe5-8d25-ba4a3f4d58fd.jpeg'), '');
  const rec = toRecord({ id: 'V1', chat_id: '905301112233@s.whatsapp.net', audio: 'statics/media/1-ad9e37ac-c658-4fe5-8d25-ba4a3f4d58fd.ogg' }, 'main');
  assert.equal(rec.message.audioMessage?.ptt, true);
  assert.equal(rec.source, 'flx-gowa');
});

test('instance/delete → remove.instance', async () => {
  const n = wp.length;
  const r = await api('DELETE', '/instance/delete/main');
  assert.equal(r.status, 200);
  await waitWp(n + 1);
  assert.equal(wp.at(-1)!.event, 'remove.instance');
  assert.equal(wp.at(-1)!.data.instance, 'main');
});
