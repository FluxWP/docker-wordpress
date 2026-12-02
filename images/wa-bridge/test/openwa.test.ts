import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { App } from '../src/server.ts';
import { Store, type Settings } from '../src/config.ts';
import { OpenWaBackend } from '../src/openwa/backend.ts';
import { WebhookQueue } from '../src/webhook.ts';
import { parseMessageId, serializeKey, toChatId, toJid, toRecord } from '../src/openwa/convert.ts';

/* ---------- fake OpenWA ---------- */

const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
let status = 'created';
const SID = '8f3c2b1a-9d4e-4c7a-8b2f-1e6d5a4c3b2a';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function fakeOpenWa(): Server {
  return createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const url = new URL(req.url || '/', 'http://x');
    const path = url.pathname;
    calls.push({ method: req.method || '', path, body });
    const json = (code: number, j: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(j));
    };
    if (req.headers['x-api-key'] !== 'owa-admin-key-0123456789') return json(401, { message: 'no' });
    const sess = () => ({ id: SID, name: 'main', status, phone: status === 'ready' ? '905300000000' : undefined, pushName: 'Dernek', createdAt: '', updatedAt: '' });
    if (path === '/api/infra/engines/current') return json(200, { engineType: 'whatsapp-web.js' });
    if (path === '/api/sessions' && req.method === 'GET') return json(200, url.searchParams.get('name') === 'main' && status !== 'created' ? [sess()] : []);
    if (path === '/api/sessions' && req.method === 'POST') {
      status = 'disconnected';
      return json(201, sess());
    }
    if (path === `/api/sessions/${SID}` && req.method === 'GET') return json(200, sess());
    if (path === `/api/sessions/${SID}/start`) {
      status = 'qr_ready';
      return json(200, sess());
    }
    if (path === `/api/sessions/${SID}/qr`) return json(200, { qrCode: PNG, status });
    if (path === `/api/sessions/${SID}/webhooks` && req.method === 'GET') return json(200, []);
    if (path === `/api/sessions/${SID}/webhooks`) return json(201, { id: 'hook-1' });
    if (path === `/api/sessions/${SID}/messages/send-text`) {
      if (String(body.chatId).startsWith('900')) return json(400, { message: 'not on WhatsApp' });
      return json(201, { messageId: `true_${body.chatId}_3EB0SENT01`, timestamp: 1764680000 });
    }
    if (path === `/api/sessions/${SID}/messages/send-image`) return json(201, { messageId: `true_${body.chatId}_3EB0IMG01`, timestamp: 1764680001 });
    if (path.startsWith(`/api/sessions/${SID}/contacts/check/`)) {
      const n = decodeURIComponent(path.split('/').pop() || '');
      return json(200, { number: n, exists: !n.startsWith('900'), whatsappId: `${n}@c.us` });
    }
    if (path.endsWith('/media')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(Buffer.from('JPEGDATA'));
    }
    if (path === `/api/sessions/${SID}/messages/react`) return json(200, { success: true });
    if (path.includes('/history')) {
      return json(200, [
        { id: 'false_905301112233@c.us_AAA1', from: '905301112233@c.us', to: '905300000000@c.us', chatId: '905301112233@c.us', body: 'eski', type: 'text', timestamp: 1764600000, fromMe: false, isGroup: false },
        { id: 'true_905301112233@c.us_AAA2', from: '905300000000@c.us', to: '905301112233@c.us', chatId: '905301112233@c.us', body: 'cevap', type: 'text', timestamp: 1764600100, fromMe: true, isGroup: false },
      ]);
    }
    return json(404, { message: 'not found ' + path });
  });
}

/* ---------- fake WordPress webhook ---------- */

const wp: Array<{ event: string; data: Record<string, unknown> & { key?: Record<string, unknown>; message?: Record<string, unknown> } }> = [];
function fakeWp(): Server {
  return createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    wp.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.end('ok');
  });
}

let owaSrv: Server, wpSrv: Server, bridge: Server, base: string, dir: string;
const KEY = 'bridge-global-key-0123456789';
const SECRET = 'hook-secret-0123456789';

before(async () => {
  owaSrv = fakeOpenWa().listen(0);
  wpSrv = fakeWp().listen(0);
  dir = mkdtempSync(join(tmpdir(), 'flxo-'));
  const settings: Settings = {
    port: 0,
    backend: 'openwa',
    apiKey: KEY,
    dataDir: dir,
    publicUrl: '',
    upstreamUrl: `http://127.0.0.1:${(owaSrv.address() as AddressInfo).port}`,
    upstreamKey: 'owa-admin-key-0123456789',
    selfUrl: 'http://bridge:3000',
    hookSecret: SECRET,
    maxMediaMb: 8,
  };
  const app = new App({ settings, store: new Store(dir), hooks: new WebhookQueue({ retryMs: 1 }), backend: new OpenWaBackend(settings) });
  await app.boot();
  bridge = app.listen(0);
  await new Promise((ok) => bridge.once('listening', ok));
  base = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
});

after(() => {
  for (const s of [owaSrv, wpSrv, bridge]) s.close();
  rmSync(dir, { recursive: true, force: true });
});

const api = async (method: string, path: string, body?: unknown, key = KEY) => {
  const r = await fetch(base + path, { method, headers: { apikey: key, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
};

const owaHook = async (event: string, data: unknown, secret = SECRET) => {
  const body = JSON.stringify({ event, timestamp: new Date().toISOString(), sessionId: SID, data });
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return fetch(base + '/openwa/events', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-OpenWA-Signature': sig }, body });
};

const waitWp = async (n: number) => {
  for (let i = 0; i < 200 && wp.length < n; i++) await new Promise((ok) => setTimeout(ok, 5));
};

test('rejects calls without the key', async () => {
  const r = await api('GET', '/instance/fetchInstances', undefined, 'wrong');
  assert.equal(r.status, 401);
});

test('connect creates the OpenWA session, registers its webhook and returns the QR', async () => {
  const r = await api('GET', '/instance/connect/main');
  assert.equal(r.status, 200);
  assert.equal(r.json.base64, PNG);
  const hook = calls.find((c) => c.path === `/api/sessions/${SID}/webhooks` && c.method === 'POST');
  assert.equal(hook?.body.url, 'http://bridge:3000/openwa/events');
  assert.equal(hook?.body.secret, SECRET);
  const st = await api('GET', '/instance/connectionState/main');
  assert.equal(st.json.instance.state, 'connecting');
});

test('webhook/set stores the WordPress webhook', async () => {
  const url = `http://127.0.0.1:${(wpSrv.address() as AddressInfo).port}/wp-json/flxc/v1/webhook`;
  const r = await api('POST', '/webhook/set/main', { webhook: { enabled: true, url, events: ['MESSAGES_UPSERT', 'SEND_MESSAGE', 'MESSAGES_UPDATE', 'MESSAGES_DELETE', 'CONNECTION_UPDATE'], base64: true } });
  assert.equal(r.json.url, url);
  assert.equal(r.json.webhookBase64, true);
});

test('OpenWA webhook with a bad signature is refused', async () => {
  const r = await owaHook('session.status', { status: 'ready' }, 'not-the-secret-000000');
  assert.equal(r.status, 401);
});

test('session.authenticated → connection.update open', async () => {
  status = 'ready';
  const n = wp.length;
  await owaHook('session.authenticated', { sessionId: SID, phone: '905300000000', pushName: 'Dernek' });
  await waitWp(n + 1);
  const ev = wp.at(-1)!;
  assert.equal(ev.event, 'connection.update');
  assert.equal(ev.data.state, 'open');
  const rows = await api('GET', '/instance/fetchInstances?instanceName=main');
  assert.equal(rows.json[0].ownerJid, '905300000000@s.whatsapp.net');
});

test('sendText maps the number and answers with an Evolution record', async () => {
  const r = await api('POST', '/message/sendText/main', { number: '+90 530 111 22 33', text: 'Merhaba' });
  assert.equal(r.status, 201);
  assert.deepEqual(r.json.key, { remoteJid: '905301112233@s.whatsapp.net', fromMe: true, id: '3EB0SENT01' });
  const sent = calls.filter((c) => c.path.endsWith('/send-text')).at(-1)!;
  assert.equal(sent.body.chatId, '905301112233@c.us');
  assert.equal(sent.body.text, 'Merhaba');
});

test('number without WhatsApp → Evolution "exists":false error', async () => {
  const r = await api('POST', '/message/sendText/main', { number: '9001234567', text: 'x' });
  assert.equal(r.status, 400);
  assert.match(JSON.stringify(r.json.response.message), /"exists":false/);
});

test('echo of an API send is send.message, a phone send is messages.upsert', async () => {
  const n = wp.length;
  await owaHook('message.sent', { id: 'true_905301112233@c.us_3EB0SENT01', from: '905300000000@c.us', to: '905301112233@c.us', chatId: '905301112233@c.us', body: 'Merhaba', type: 'text', timestamp: 1764680000, fromMe: true, isGroup: false });
  await owaHook('message.sent', { id: 'true_905301112233@c.us_PHONE1', from: '905300000000@c.us', to: '905301112233@c.us', chatId: '905301112233@c.us', body: 'telefondan', type: 'text', timestamp: 1764680005, fromMe: true, isGroup: false });
  await waitWp(n + 2);
  assert.equal(wp[n].event, 'send.message');
  assert.equal(wp[n + 1].event, 'messages.upsert');
  assert.equal(wp[n + 1].data.key?.fromMe, true);
});

test('incoming text with a quote → extendedTextMessage with contextInfo', async () => {
  const n = wp.length;
  await owaHook('message.received', {
    id: 'false_905301112233@c.us_IN1',
    from: '905301112233@c.us',
    to: '905300000000@c.us',
    chatId: '905301112233@c.us',
    body: 'Teşekkürler',
    type: 'text',
    timestamp: 1764680010,
    fromMe: false,
    isGroup: false,
    contact: { pushName: 'Ayşe' },
    quotedMessage: { id: 'true_905301112233@c.us_3EB0SENT01', body: 'Merhaba' },
  });
  await waitWp(n + 1);
  const ev = wp.at(-1)!;
  assert.equal(ev.event, 'messages.upsert');
  assert.equal(ev.data.pushName, 'Ayşe');
  assert.deepEqual(ev.data.key, { remoteJid: '905301112233@s.whatsapp.net', fromMe: false, id: 'IN1' });
  const x = ev.data.message!.extendedTextMessage as { text: string; contextInfo: { stanzaId: string } };
  assert.equal(x.text, 'Teşekkürler');
  assert.equal(x.contextInfo.stanzaId, '3EB0SENT01');
});

test('incoming image without inline data gets base64 from the media route', async () => {
  const n = wp.length;
  await owaHook('message.received', {
    id: 'false_905301112233@c.us_IMG1',
    from: '905301112233@c.us',
    to: '905300000000@c.us',
    chatId: '905301112233@c.us',
    body: 'dekont',
    type: 'image',
    timestamp: 1764680020,
    fromMe: false,
    isGroup: false,
    media: { mimetype: 'image/jpeg', omitted: true, sizeBytes: 8 },
  });
  await waitWp(n + 1);
  const m = wp.at(-1)!.data.message as { imageMessage: { caption: string; mimetype: string }; base64: string };
  assert.equal(m.imageMessage.caption, 'dekont');
  assert.equal(m.imageMessage.mimetype, 'image/jpeg');
  assert.equal(Buffer.from(m.base64, 'base64').toString(), 'JPEGDATA');
});

test('ack, revoke and reaction events', async () => {
  const n = wp.length;
  await owaHook('message.ack', { id: 'x', messageId: 'true_905301112233@c.us_3EB0SENT01', status: 'read', ack: 3, chatId: '905301112233@c.us' });
  await owaHook('message.revoked', { id: 'false_905301112233@c.us_NOTICE', revokedId: 'false_905301112233@c.us_IN1', chatId: '905301112233@c.us', type: 'revoked', body: '' });
  await owaHook('message.reaction', { messageId: 'true_905301112233@c.us_3EB0SENT01', chatId: '905301112233@c.us', reaction: '👍', senderId: '905301112233@c.us' });
  await waitWp(n + 3);
  assert.equal(wp[n].event, 'messages.update');
  assert.equal(wp[n].data.keyId, '3EB0SENT01');
  assert.equal(wp[n].data.status, 'READ');
  assert.equal(wp[n + 1].event, 'messages.delete');
  assert.equal(wp[n + 1].data.id, 'IN1');
  const r = wp[n + 2].data.message!.reactionMessage as { key: { id: string; fromMe: boolean }; text: string };
  assert.equal(r.text, '👍');
  assert.equal(r.key.id, '3EB0SENT01');
  assert.equal(r.key.fromMe, true);
});

test('sendReaction resolves the remembered OpenWA id', async () => {
  await api('POST', '/message/sendReaction/main', { key: { remoteJid: '905301112233@s.whatsapp.net', fromMe: false, id: 'IN1' }, reaction: '❤️' });
  const c = calls.filter((x) => x.path.endsWith('/messages/react')).at(-1)!;
  assert.equal(c.body.messageId, 'false_905301112233@c.us_IN1');
});

test('sendMedia passes URL media and caption', async () => {
  const r = await api('POST', '/message/sendMedia/main', { number: '905301112233', mediatype: 'image', mimetype: 'image/png', media: 'https://site.example/sertifika.png', caption: 'Sertifikanız', fileName: 'sertifika.png' });
  assert.equal(r.status, 201);
  assert.equal(r.json.key.id, '3EB0IMG01');
  const c = calls.filter((x) => x.path.endsWith('/send-image')).at(-1)!;
  assert.equal(c.body.url, 'https://site.example/sertifika.png');
  assert.equal(c.body.caption, 'Sertifikanız');
});

test('findMessages pages the chat history', async () => {
  const r = await api('POST', '/chat/findMessages/main', { where: { key: { remoteJid: '905301112233@s.whatsapp.net' } }, offset: 1, page: 1 });
  assert.equal(r.json.messages.total, 2);
  assert.equal(r.json.messages.records[0].message.conversation, 'cevap');
  assert.equal(r.json.messages.records[0].key.fromMe, true);
});

test('whatsappNumbers', async () => {
  const r = await api('POST', '/chat/whatsappNumbers/main', { numbers: ['905301112233', '9001234567'] });
  assert.deepEqual(r.json.map((x: { exists: boolean }) => x.exists), [true, false]);
  assert.equal(r.json[0].jid, '905301112233@s.whatsapp.net');
});

test('id helpers', () => {
  assert.equal(toChatId('+90 (530) 111 22 33'), '905301112233@c.us');
  assert.equal(toChatId('905301112233@s.whatsapp.net'), '905301112233@c.us');
  assert.equal(toChatId('120363@g.us'), '120363@g.us');
  assert.equal(toJid('905301112233@c.us'), '905301112233@s.whatsapp.net');
  assert.deepEqual(parseMessageId('false_120363@g.us_ABC_905301112233@c.us'), { remoteJid: '120363@g.us', fromMe: false, id: 'ABC', participant: '905301112233@s.whatsapp.net' });
  assert.equal(serializeKey({ remoteJid: '905301112233@s.whatsapp.net', fromMe: true, id: 'X' }), 'true_905301112233@c.us_X');
  const rec = toRecord({ id: 'false_120363@g.us_G1', from: '120363@g.us', to: '9053@c.us', chatId: '120363@g.us', body: 'selam', type: 'text', timestamp: 1, fromMe: false, isGroup: true, author: '905301112233@c.us' }, 'main');
  assert.equal(rec.key.participant, '905301112233@s.whatsapp.net');
});
