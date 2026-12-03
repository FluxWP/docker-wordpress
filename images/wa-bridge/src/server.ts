import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type {
  CreateBody,
  EvoMessage,
  EvoMessageRecord,
  MediaType,
  MessageKey,
  QrResponse,
  ReactionBody,
  SendAudioBody,
  SendMediaBody,
  SendStatusBody,
  SendTextBody,
  UpdateMessageBody,
} from './contract.ts';
import { HttpError } from './contract.ts';
import { EVOLUTION_COMPAT, SETTINGS_APPLIED, VERSION, normalizeSettings, safeEqual, validName, type Settings, type Store } from './config.ts';
import { jidUser, mediaKind, sameUser, splitDataUrl, toEvoJid } from './convert.ts';
import type { Backend, MediaIn, QuotedKey, SentRef } from './backend.ts';
import { Session } from './session.ts';
import { hookJson, normalizeHook, type WebhookQueue } from './webhook.ts';

/*
 * Evolution API v2 compatible endpoints, the same set as FluxWP/whatsapp-api (flx-wpapi) plus the few
 * extra ones Flux Chat / Flux Social call (deleteMessageForEveryone, findGroupInfos, sendStatus).
 * Auth: "apikey" header = global key (FLX_BRIDGE_KEY) or that instance's own token.
 * Everything WhatsApp-side goes through the Backend (OpenWA or GOWA).
 */

type Json = Record<string, unknown>;
interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: Json;
  raw: Buffer;
  global: boolean;
}
type Handler = (c: Ctx) => Promise<unknown>;
interface Route {
  method: string;
  re: RegExp;
  keys: string[];
  handler: Handler;
  large: boolean;
  open: boolean;
}

export interface AppDeps {
  settings: Settings;
  store: Store;
  hooks: WebhookQueue;
  backend: Backend;
}

export class App {
  sessions = new Map<string, Session>();
  private routes: Route[] = [];
  private d: AppDeps;

  constructor(deps: AppDeps) {
    this.d = deps;
    this.register();
  }

  /* ---------- sessions ---------- */

  exists(name: string): boolean {
    return !!this.d.store.instances[name];
  }

  session(name: string): Session {
    let s = this.sessions.get(name);
    if (!s) {
      s = new Session(name, this.d);
      this.sessions.set(name, s);
    }
    return s;
  }

  create(name: string, token = ''): Session {
    if (!validName(name)) throw new HttpError(400, 'instanceName may only contain letters, digits, - and _');
    this.d.store.instances[name] = { token: String(token || ''), createdAt: Date.now() };
    this.d.store.save();
    return this.session(name);
  }

  async remove(name: string): Promise<void> {
    const s = this.sessions.get(name) || this.session(name);
    await s.destroy();
    s.emit('remove.instance', { instance: name });
    this.sessions.delete(name);
    delete this.d.store.instances[name];
    this.d.store.save();
  }

  get backend(): Backend {
    return this.d.backend;
  }

  get engine(): string {
    return this.d.backend.engine();
  }

  /** Waits for the backend, then re-registers the webhooks of saved instances (the backend may have been reset). */
  async boot(): Promise<void> {
    await this.backend.boot();
    for (const name of Object.keys(this.d.store.instances)) {
      const s = this.session(name);
      await s.ensureHook().catch((e: Error) => console.warn(`[${name}] ${this.backend.kind} webhook: ${e.message}`));
      await s.refresh().catch(() => null);
    }
  }

  private instanceOf(c: Ctx, create = false): Session {
    const name = c.params.instance;
    if (!this.exists(name)) {
      if (create && c.global) return this.create(name);
      throw new HttpError(404, `The "${name}" instance does not exist`);
    }
    return this.session(name);
  }

  /* ---------- HTTP plumbing ---------- */

  private on(method: string, path: string, handler: Handler, opt: { large?: boolean; open?: boolean } = {}): void {
    const keys: string[] = [];
    const re = new RegExp(
      '^' +
        path.replace(/:(\w+)/g, (_m, k: string) => {
          keys.push(k);
          return '([^/]+)';
        }) +
        '/?$',
    );
    this.routes.push({ method, re, keys, handler, large: !!opt.large, open: !!opt.open });
  }

  listen(port: number): Server {
    const srv = createServer((req, res) => void this.handle(req, res));
    srv.listen(port);
    return srv;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', 'http://localhost');
    const method = (req.method || 'GET').toUpperCase();
    let route: Route | undefined;
    let m: RegExpExecArray | null = null;
    for (const r of this.routes) {
      if (r.method !== method) continue;
      m = r.re.exec(url.pathname);
      if (m) {
        route = r;
        break;
      }
    }
    if (!route || !m) return send(res, 404, errBody(404, 'Cannot ' + method + ' ' + url.pathname));
    const params: Record<string, string> = {};
    route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m![i + 1])));
    try {
      const ctx: Ctx = { req, res, params, query: url.searchParams, body: {}, raw: Buffer.alloc(0), global: false };
      if (!route.open) this.auth(ctx);
      if (method !== 'GET' && method !== 'HEAD') {
        ctx.raw = await readBody(req, route.large ? 80 * 1024 * 1024 : 1024 * 1024);
        ctx.body = parseJson(ctx.raw);
      }
      const out = await route.handler(ctx);
      if (!res.headersSent) send(res, method === 'POST' && /\/(message|chat|instance\/create)/.test(url.pathname) && !/find|fetch|whatsappNumbers/.test(url.pathname) ? 201 : 200, out);
    } catch (e) {
      const err = e as HttpError & { response?: unknown };
      const status = err.status || 400;
      send(res, status, errBody(status, err.response ?? err.message ?? String(e), err.code));
    }
  }

  private auth(c: Ctx): void {
    const key = String(c.req.headers.apikey || '');
    if (key && safeEqual(key, this.d.settings.apiKey)) {
      c.global = true;
      return;
    }
    const name = c.params.instance;
    const t = name ? this.d.store.instances[name]?.token : '';
    if (key && t && safeEqual(key, t)) return;
    throw new HttpError(401, 'Unauthorized');
  }

  /* ---------- helpers ---------- */

  private async typing(s: Session, id: string, chat: string, ms: number, state: 'typing' | 'recording' = 'typing'): Promise<void> {
    const delay = Math.min(Math.max(0, Number(ms) || 0), 20000);
    if (!delay || chat.endsWith('@g.us')) return;
    await this.backend.typing(s, id, chat, state).catch(() => null);
    await new Promise((ok) => setTimeout(ok, delay));
    await this.backend.typing(s, id, chat, 'paused').catch(() => null);
  }

  /** Turns a send failure into the Evolution error FluxWP understands ("exists":false for a number without WhatsApp). */
  private async sendError(s: Session, id: string, chat: string, e: unknown): Promise<never> {
    const err = e as HttpError;
    // OpenWA answers 400, GOWA 500 for a number without WhatsApp; only an unreachable backend (502 from the client) is skipped.
    if (!chat.endsWith('@g.us') && !/not reachable/.test(String(err?.message || ''))) {
      const st = await this.backend.check(s, id, jidUser(chat)).catch(() => null);
      if (st && st.exists === false) {
        const x = new HttpError(400, 'exists false') as HttpError & { response: unknown };
        x.response = [{ exists: false, jid: chat, number: jidUser(chat) }];
        throw x;
      }
    }
    throw err instanceof HttpError ? err : new HttpError(500, String((e as Error)?.message || e));
  }

  private quoted(q: SendTextBody['quoted'], chat: string): QuotedKey | undefined {
    const k = q?.key;
    return k?.id ? { ...k, id: k.id, remoteJid: k.remoteJid ? toEvoJid(k.remoteJid) : chat } : undefined;
  }

  /** Evolution media argument → { url | base64, mimetype }. URLs go to the backend as they are (it fetches them through its own SSRF guard). */
  private mediaInput(media: string, mime: string): MediaIn {
    switch (mediaKind(media)) {
      case 'url':
        return { url: media.trim(), mimetype: mime || undefined };
      case 'dataurl': {
        const p = splitDataUrl(media.trim());
        return { base64: p.base64, mimetype: mime || p.mime };
      }
      case 'base64':
        return { base64: media.replace(/\s/g, ''), mimetype: mime || undefined };
      default:
        throw new HttpError(400, 'media must be an http(s) URL, a data URL or base64');
    }
  }

  /** Answer of a send route; send.message comes from the backend's echo or, without one, from here. */
  private sent(s: Session, chat: string, ref: SentRef, message: EvoMessage, messageType: string): EvoMessageRecord {
    const keyId = this.backend.keyId(ref.id);
    s.remember(keyId, ref.id);
    const rec = s.sentRecord({ remoteJid: chat, id: keyId }, message, messageType, ref.timestamp);
    if (this.backend.echoesSends) s.markSent(keyId);
    else s.emit('send.message', rec);
    return rec;
  }

  private key(k: { remoteJid?: string; id?: string; fromMe?: boolean; participant?: string }, chat = ''): MessageKey {
    return { remoteJid: toEvoJid(k.remoteJid || chat), fromMe: k.fromMe !== false, id: String(k.id || ''), participant: k.participant ? toEvoJid(k.participant) : undefined };
  }

  /* ---------- routes ---------- */

  private register(): void {
    const b = this.backend;
    const client = `flx-${b.kind}`;
    this.on('GET', '/', async () => ({
      status: 200,
      message: `Welcome to the Evolution API compatible ${client}`,
      version: EVOLUTION_COMPAT,
      clientName: client,
      flxbridge: VERSION,
      backend: b.kind,
    }), { open: true });
    this.on('GET', '/healthz', async () => ({ ok: true, backend: b.kind, engine: b.engine() || null }), { open: true });

    /* Backend → bridge: signed webhook, re-emitted to WordPress in Evolution format. */
    this.on('POST', b.hookPath, async (c) => {
      if (!this.d.settings.hookSecret || !b.verify(c.req.headers, c.raw)) throw new HttpError(401, 'Bad signature');
      const ev = b.parse(c.body);
      if (!ev) return { ok: true };
      const list = [...this.sessions.values()];
      const s =
        list.find((x) => !!ev.sessionId && x.conf?.sessionId === ev.sessionId) ||
        list.find((x) => !!ev.sessionId && x.name === ev.sessionId) ||
        list.find((x) => !!ev.jid && sameUser(x.me?.jid || '', ev.jid));
      if (s) await s.onEvent(ev.event, ev.data);
      return { ok: true };
    }, { open: true, large: true });

    /* Instance */
    this.on('POST', '/instance/create', async (c) => {
      if (!c.global) throw new HttpError(401, 'Unauthorized');
      const body = c.body as CreateBody;
      const name = String(body.instanceName || '').trim();
      if (this.exists(name)) throw new HttpError(403, `This name "${name}" is already in use.`);
      const s = this.create(name, body.token || '');
      if (body.webhook?.url) {
        s.conf.webhook = normalizeHook(body.webhook as Json);
        this.d.store.save();
      }
      await s.sid();
      let qrcode: QrResponse | undefined;
      if (body.qrcode) {
        await s.connect(body.number || '');
        qrcode = { pairingCode: s.pairingCode || null, code: '', base64: s.qr, count: 1 };
      }
      return {
        instance: { instanceName: s.name, instanceId: s.name, integration: b.integration, status: s.state },
        hash: s.conf.token || this.d.settings.apiKey,
        webhook: hookJson(s.conf.webhook),
        qrcode,
      };
    });

    this.on('GET', '/instance/fetchInstances', async (c) => {
      const only = String(c.query.get('instanceName') || c.query.get('instanceId') || '');
      let names = Object.keys(this.d.store.instances);
      if (!c.global || only) names = names.filter((n) => n === only);
      const out = [];
      for (const n of names) {
        const s = this.session(n);
        await s.refresh().catch(() => null);
        out.push(s.row());
      }
      return out;
    });

    this.on('GET', '/instance/connect/:instance', async (c) => {
      const s = this.instanceOf(c, true);
      await s.connect(String(c.query.get('number') || ''));
      if (s.state === 'open') return { instance: { instanceName: s.name, state: 'open' } };
      return { pairingCode: s.pairingCode || null, code: '', base64: s.qr, count: 1 } satisfies QrResponse;
    });

    this.on('GET', '/instance/connectionState/:instance', async (c) => {
      const s = this.instanceOf(c);
      await s.refresh().catch(() => null);
      return { instance: { instanceName: s.name, state: s.state } };
    });

    const restart: Handler = async (c) => {
      const s = this.instanceOf(c);
      await s.restart();
      return { instance: { instanceName: s.name, state: s.state } };
    };
    this.on('PUT', '/instance/restart/:instance', restart);
    this.on('POST', '/instance/restart/:instance', restart);

    this.on('DELETE', '/instance/logout/:instance', async (c) => {
      await this.instanceOf(c).logout();
      return { status: 'SUCCESS', error: false, response: { message: 'Instance logged out' } };
    });

    this.on('DELETE', '/instance/delete/:instance', async (c) => {
      if (!c.global) throw new HttpError(401, 'Unauthorized');
      this.instanceOf(c);
      await this.remove(c.params.instance);
      return { status: 'SUCCESS', error: false, response: { message: 'Instance deleted' } };
    });

    /* Webhook (WordPress side) */
    this.on('POST', '/webhook/set/:instance', async (c) => {
      const s = this.instanceOf(c);
      const w = ((c.body.webhook as Json) || c.body) as Json;
      if (w.url && !/^https?:\/\//i.test(String(w.url))) throw new HttpError(400, 'Invalid url');
      s.conf.webhook = normalizeHook(w);
      this.d.store.save();
      await s.ensureHook().catch((e: Error) => console.warn(`[${s.name}] ${b.kind} webhook: ${e.message}`));
      return hookJson(s.conf.webhook);
    });
    this.on('GET', '/webhook/find/:instance', async (c) => hookJson(this.instanceOf(c).conf.webhook));

    /* Instance settings (Evolution /settings): stored, a few applied (SETTINGS_APPLIED) */
    this.on('GET', '/settings/find/:instance', async (c) => ({ ...normalizeSettings(this.instanceOf(c).conf.settings as Json | undefined), applied: SETTINGS_APPLIED }));
    this.on('POST', '/settings/set/:instance', async (c) => {
      const s = this.instanceOf(c);
      s.conf.settings = normalizeSettings({ ...(s.conf.settings as Json | undefined), ...c.body });
      this.d.store.save();
      return { settings: { instanceName: s.name, ...s.conf.settings }, applied: SETTINGS_APPLIED };
    });

    /* Send */
    this.on('POST', '/message/sendText/:instance', async (c) => {
      const body = c.body as unknown as SendTextBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      const chat = toEvoJid(String(body.number || ''));
      const text = String(body.text ?? '');
      if (!chat || !text) throw new HttpError(400, 'number and text required');
      await this.typing(s, id, chat, Number(body.delay) || 0);
      const mentions = (body.mentioned || []).map((n) => toEvoJid(String(n))).filter(Boolean);
      let r: SentRef;
      try {
        r = await b.sendText(s, id, { chat, text, mentions, linkPreview: body.linkPreview !== false, quoted: this.quoted(body.quoted, chat) });
      } catch (e) {
        return this.sendError(s, id, chat, e);
      }
      return this.sent(s, chat, r, { conversation: text }, 'conversation');
    }, { large: true });

    this.on('POST', '/message/sendMedia/:instance', async (c) => {
      const body = c.body as unknown as SendMediaBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      const chat = toEvoJid(String(body.number || ''));
      if (!chat) throw new HttpError(400, 'number required');
      const type: MediaType = (['image', 'video', 'audio', 'document'] as const).includes(body.mediatype as MediaType) ? (body.mediatype as MediaType) : 'document';
      const media = this.mediaInput(String(body.media || ''), String(body.mimetype || ''));
      const fileName = String(body.fileName || '') || undefined;
      const caption = type === 'audio' ? undefined : String(body.caption || '') || undefined;
      await this.typing(s, id, chat, Number(body.delay) || 0);
      let r: SentRef;
      try {
        r = await b.sendMedia(s, id, { chat, type, media, caption, fileName, quoted: this.quoted(body.quoted, chat) });
      } catch (e) {
        return this.sendError(s, id, chat, e);
      }
      const field = `${type}Message` as 'imageMessage' | 'videoMessage' | 'audioMessage' | 'documentMessage';
      const msg: EvoMessage = { [field]: { caption, mimetype: media.mimetype, fileName } };
      return this.sent(s, chat, r, msg, field);
    }, { large: true });

    this.on('POST', '/message/sendWhatsAppAudio/:instance', async (c) => {
      const body = c.body as unknown as SendAudioBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      const chat = toEvoJid(String(body.number || ''));
      if (!chat) throw new HttpError(400, 'number required');
      const media = this.mediaInput(String(body.audio || ''), '');
      await this.typing(s, id, chat, Number(body.delay) || 0, 'recording');
      let r: SentRef;
      try {
        r = await b.sendMedia(s, id, { chat, type: 'audio', media, ptt: true, quoted: this.quoted(body.quoted, chat) });
      } catch (e) {
        return this.sendError(s, id, chat, e);
      }
      return this.sent(s, chat, r, { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } }, 'audioMessage');
    }, { large: true });

    this.on('POST', '/message/sendReaction/:instance', async (c) => {
      const body = c.body as unknown as ReactionBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      if (!body.key?.id || !body.key?.remoteJid) throw new HttpError(400, 'key.remoteJid and key.id required');
      await b.react(s, id, this.key(body.key), String(body.reaction ?? ''));
      return { key: { ...body.key, fromMe: true }, message: { reactionMessage: { key: body.key, text: String(body.reaction ?? '') } }, status: 'PENDING' };
    });

    this.on('POST', '/message/sendStatus/:instance', async (c) => {
      const body = c.body as unknown as SendStatusBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      if (!['text', 'image', 'video', 'audio'].includes(body.type)) throw new HttpError(400, 'type must be text, image, video or audio');
      const media = body.type === 'text' ? undefined : this.mediaInput(String(body.content || ''), '');
      const sid = await b.sendStatus(s, id, body, media);
      return { status: 'PENDING', key: { remoteJid: 'status@broadcast', fromMe: true, id: b.keyId(sid) } };
    }, { large: true });

    /* Chat */
    this.on('POST', '/chat/markMessageAsRead/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const keys = (Array.isArray(c.body.readMessages) ? c.body.readMessages : []) as Array<{ remoteJid?: string; id?: string; fromMe?: boolean; participant?: string }>;
      const list = keys.filter((k) => k?.id && k?.remoteJid).map((k) => ({ ...this.key(k), fromMe: !!k.fromMe }));
      if (list.length) await b.read(s, id, list).catch(() => null);
      return { message: 'Read messages', read: 'success' };
    });

    this.on('POST', '/chat/sendPresence/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const chat = toEvoJid(String(c.body.number || ''));
      const presence = String(c.body.presence || 'composing');
      if (presence === 'composing' || presence === 'recording') {
        await this.typing(s, id, chat, Math.min(Number(c.body.delay) || 0, 60000), presence === 'recording' ? 'recording' : 'typing');
      } else if (presence === 'paused') {
        await b.typing(s, id, chat, 'paused').catch(() => null);
      }
      return { presence };
    });

    // Disappearing messages for a whole chat (FluxWP: staff chats). Same route as Flux WhatsApp API 0.2.0.
    this.on('POST', '/chat/updateDisappearing/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const chat = toEvoJid(String(c.body.number || ''));
      const exp = Number(c.body.expiration ?? 0);
      if (!chat) throw new HttpError(400, 'number required');
      if (![0, 86400, 604800, 7776000].includes(exp)) throw new HttpError(400, 'expiration must be 0, 86400, 604800 or 7776000');
      if (!b.disappearing) throw new HttpError(501, 'This WhatsApp server cannot set disappearing messages for a chat');
      await b.disappearing(s, id, chat, exp);
      return { number: chat, expiration: exp };
    });

    this.on('POST', '/chat/fetchProfilePictureUrl/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const jid = toEvoJid(String(c.body.number || ''));
      const url = await b.picture(s, id, jid).catch(() => null);
      return { wuid: jid, profilePictureUrl: url || null };
    });

    this.on('POST', '/chat/whatsappNumbers/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const nums = (Array.isArray(c.body.numbers) ? c.body.numbers : []).map(String).slice(0, 200);
      const out = [];
      for (const n of nums) {
        const digits = n.includes('@') ? jidUser(n) : n.replace(/\D/g, '');
        const st = await b.check(s, id, digits).catch(() => null);
        out.push({ exists: !!st?.exists, jid: st?.jid || toEvoJid(n), number: n });
      }
      return out;
    });

    this.on('POST', '/chat/getBase64FromMediaMessage/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const k = ((c.body.message as Json)?.key || {}) as { id?: string; remoteJid?: string; fromMe?: boolean; participant?: string };
      if (!k.id) throw new HttpError(400, 'message.key.id required');
      const out = await b.media(s, id, { ...this.key(k), fromMe: !!k.fromMe });
      const msg = (c.body.message || {}) as { message?: EvoMessage; messageType?: string };
      const inner = msg.message || {};
      const m = inner.imageMessage || inner.videoMessage || inner.audioMessage || inner.documentMessage || inner.stickerMessage || {};
      return {
        mediaType: msg.messageType || '',
        fileName: m.fileName || out.fileName || '',
        size: { fileLength: out.data.length },
        mimetype: m.mimetype || out.mimetype || 'application/octet-stream',
        base64: out.data.toString('base64'),
      };
    });

    this.on('POST', '/chat/findChats/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const chats = await b.chats(s, id, 500);
      return chats
        .filter((ch) => ch.jid && ch.jid !== 'status@broadcast')
        .sort((x, y) => y.timestamp - x.timestamp)
        .map((ch) => ({
          id: ch.jid,
          remoteJid: ch.jid,
          pushName: ch.name || null,
          profilePicUrl: null,
          updatedAt: new Date((ch.timestamp || 0) * 1000).toISOString(),
          unreadCount: ch.unread || 0,
          instanceId: s.name,
        }));
    });

    this.on('POST', '/chat/findMessages/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const where = (c.body.where || {}) as { key?: { remoteJid?: string } };
      const limit = Math.max(1, Math.min(500, Number(c.body.offset) || 50));
      const page = Math.max(1, Number(c.body.page) || 1);
      const jid = String(where.key?.remoteJid || '');
      const chats = jid ? [toEvoJid(jid)] : (await b.chats(s, id, 30)).filter((ch) => ch.jid !== 'status@broadcast').map((ch) => ch.jid);
      let list: EvoMessageRecord[] = [];
      for (const chat of chats) list = list.concat(await b.history(s, id, chat, Math.min(1000, page * limit)).catch(() => [] as EvoMessageRecord[]));
      list.sort((x, y) => y.messageTimestamp - x.messageTimestamp);
      const records = list.slice((page - 1) * limit, page * limit);
      return { messages: { total: list.length, pages: Math.ceil(list.length / limit), currentPage: page, records } };
    });

    this.on('POST', '/chat/updateMessage/:instance', async (c) => {
      const body = c.body as unknown as UpdateMessageBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      if (!body.key?.id) throw new HttpError(400, 'key.id required');
      const key = { ...this.key(body.key, String(body.number || '')), fromMe: true };
      const text = String(body.text ?? '');
      await b.edit(s, id, key, text);
      return { key, message: { protocolMessage: { type: 'MESSAGE_EDIT', key, editedMessage: { conversation: text } } }, status: 'PENDING' };
    });

    this.on('DELETE', '/chat/deleteMessageForEveryone/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const k = c.body as { id?: string; remoteJid?: string; fromMe?: boolean; participant?: string };
      if (!k.id || !k.remoteJid) throw new HttpError(400, 'id and remoteJid required');
      const key = this.key(k);
      await b.revoke(s, id, key);
      return { key, status: 'SUCCESS' };
    });

    /* Groups */
    this.on('GET', '/group/fetchAllGroups/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      return b.groups(s, id, c.query.get('getParticipants') === 'true');
    });

    this.on('GET', '/group/findGroupInfos/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const gid = String(c.query.get('groupJid') || '');
      if (!gid.endsWith('@g.us')) throw new HttpError(400, 'groupJid required');
      return b.group(s, id, gid);
    });

    /* Bridge status (not Evolution) */
    const status: Handler = async (c) => {
      if (!c.global) throw new HttpError(401, 'Unauthorized');
      return {
        version: VERSION,
        backend: b.kind,
        engine: b.engine() || null,
        instances: Object.keys(this.d.store.instances).map((n) => ({
          ...this.session(n).row(),
          webhookPending: this.d.hooks.pending(n),
          webhookLast: this.d.hooks.lastDelivery(n),
        })),
      };
    };
    this.on('GET', '/flxb/status', status);
    this.on('GET', '/flxo/status', status);
  }
}

function errBody(status: number, message: unknown, code = '') {
  return {
    status,
    error: status === 404 ? 'Not Found' : status === 401 ? 'Unauthorized' : status >= 500 ? 'Internal Server Error' : 'Bad Request',
    response: { message: Array.isArray(message) ? message : [message] },
    ...(code ? { code } : {}),
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const s = JSON.stringify(body ?? {});
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(s);
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, 'Body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function parseJson(raw: Buffer): Json {
  if (!raw.length) return {};
  try {
    const j = JSON.parse(raw.toString('utf8')) as unknown;
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Json) : {};
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}
