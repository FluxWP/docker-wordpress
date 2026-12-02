import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHmac } from 'node:crypto';
import type {
  CreateBody,
  EvoMessage,
  GroupRow,
  MediaType,
  QrResponse,
  ReactionBody,
  SendAudioBody,
  SendMediaBody,
  SendStatusBody,
  SendTextBody,
  UpdateMessageBody,
} from './contract.ts';
import { HttpError } from './contract.ts';
import { EVOLUTION_COMPAT, VERSION, safeEqual, validName, type Settings, type Store } from './config.ts';
import { mediaKind, parseMessageId, splitDataUrl, toChatId, toJid, toRecord } from './convert.ts';
import type { OpenWa, OwaGroupInfo, OwaMessage, OwaSendResult, OwaWebhookBody } from './openwa.ts';
import { Session } from './session.ts';
import { hookJson, normalizeHook, type WebhookQueue } from './webhook.ts';

/*
 * Evolution API v2 compatible endpoints, the same set as FluxWP/whatsapp-api (flx-wpapi) plus the few
 * extra ones Flux Chat / Flux Social call (deleteMessageForEveryone, findGroupInfos, sendStatus).
 * Auth: "apikey" header = global key (OPENWA_API_KEY) or that instance's own token.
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
  owa: OpenWa;
}

export class App {
  sessions = new Map<string, Session>();
  private routes: Route[] = [];
  engine = '';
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
      s = new Session(name, { ...this.d, engine: () => this.engine });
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
    this.sessions.delete(name);
    delete this.d.store.instances[name];
    this.d.store.save();
  }

  /** Reads the OpenWA engine and re-registers the webhooks of saved instances (OpenWA may have been reset). */
  async boot(): Promise<void> {
    for (let n = 0; n < 60; n++) {
      try {
        this.engine = (await this.d.owa.engine()).engineType || '';
        break;
      } catch {
        await new Promise((ok) => setTimeout(ok, 2000));
      }
    }
    for (const name of Object.keys(this.d.store.instances)) {
      const s = this.session(name);
      await s.ensureHook().catch((e: Error) => console.warn(`[${name}] OpenWA webhook: ${e.message}`));
      await s.refresh();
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

  private async typing(id: string, chat: string, ms: number, state: 'typing' | 'recording' = 'typing'): Promise<void> {
    const delay = Math.min(Math.max(0, Number(ms) || 0), 20000);
    if (!delay || chat.endsWith('@g.us')) return;
    await this.d.owa.typing(id, chat, state).catch(() => null);
    await new Promise((ok) => setTimeout(ok, delay));
    await this.d.owa.typing(id, chat, 'paused').catch(() => null);
  }

  /** Turns an OpenWA send failure into the Evolution error FluxWP understands ("exists":false for a number without WhatsApp). */
  private async sendError(id: string, chat: string, e: unknown): Promise<never> {
    const err = e as HttpError;
    if (!chat.endsWith('@g.us') && (!err.status || err.status < 500 || err.status === 502)) {
      const st = await this.d.owa.check(id, chat.split('@')[0]).catch(() => null);
      if (st && st.exists === false) {
        const x = new HttpError(400, 'exists false') as HttpError & { response: unknown };
        x.response = [{ exists: false, jid: toJid(chat), number: chat.split('@')[0] }];
        throw x;
      }
    }
    throw err instanceof HttpError ? err : new HttpError(500, String((e as Error)?.message || e));
  }

  private quotedId(s: Session, q: SendTextBody['quoted']): string | undefined {
    const k = q?.key;
    return k?.id ? s.resolveId({ ...k, id: k.id }) : undefined;
  }

  /** Evolution media argument → OpenWA { url | base64, mimetype }. URLs go to OpenWA as they are (it fetches them through its SSRF guard). */
  private mediaInput(media: string, mime: string): { url?: string; base64?: string; mimetype?: string } {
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

  /* ---------- routes ---------- */

  private register(): void {
    this.on('GET', '/', async () => ({
      status: 200,
      message: 'Welcome to the Evolution API compatible flx-openwa',
      version: EVOLUTION_COMPAT,
      clientName: 'flx-openwa',
      flxopenwa: VERSION,
    }), { open: true });
    this.on('GET', '/healthz', async () => ({ ok: true, engine: this.engine || null }), { open: true });

    /* OpenWA → bridge: signed webhook, re-emitted to WordPress in Evolution format. */
    this.on('POST', '/openwa/events', async (c) => {
      const sig = String(c.req.headers['x-openwa-signature'] || '');
      const want = 'sha256=' + createHmac('sha256', this.d.settings.hookSecret).update(c.raw).digest('hex');
      if (!this.d.settings.hookSecret || !safeEqual(sig, want)) throw new HttpError(401, 'Bad signature');
      const b = c.body as unknown as OwaWebhookBody;
      if (b.event === 'test') return { ok: true };
      const s = [...this.sessions.values()].find((x) => x.conf?.sessionId === b.sessionId);
      if (s) await s.onEvent(String(b.event), (b.data || {}) as Record<string, unknown>);
      return { ok: true };
    }, { open: true, large: true });

    /* Instance */
    this.on('POST', '/instance/create', async (c) => {
      if (!c.global) throw new HttpError(401, 'Unauthorized');
      const b = c.body as CreateBody;
      const name = String(b.instanceName || '').trim();
      if (this.exists(name)) throw new HttpError(403, `This name "${name}" is already in use.`);
      const s = this.create(name, b.token || '');
      if (b.webhook?.url) {
        s.conf.webhook = normalizeHook(b.webhook as Json);
        this.d.store.save();
      }
      await s.sid();
      let qrcode: QrResponse | undefined;
      if (b.qrcode) {
        await s.connect(b.number || '');
        qrcode = { pairingCode: s.pairingCode || null, code: '', base64: s.qr, count: 1 };
      }
      return {
        instance: { instanceName: s.name, instanceId: s.name, integration: 'WHATSAPP-OPENWA', status: s.state },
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
        await s.refresh();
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
      await s.refresh();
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
      await s.ensureHook().catch((e: Error) => console.warn(`[${s.name}] OpenWA webhook: ${e.message}`));
      return hookJson(s.conf.webhook);
    });
    this.on('GET', '/webhook/find/:instance', async (c) => hookJson(this.instanceOf(c).conf.webhook));

    /* Send */
    this.on('POST', '/message/sendText/:instance', async (c) => {
      const b = c.body as unknown as SendTextBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      const chat = toChatId(String(b.number || ''));
      const text = String(b.text ?? '');
      if (!chat || !text) throw new HttpError(400, 'number and text required');
      await this.typing(id, chat, Number(b.delay) || 0);
      const mentions = (b.mentioned || []).map((n) => toChatId(String(n))).filter(Boolean);
      let r: OwaSendResult;
      try {
        r = await this.d.owa.sendText(id, {
          chatId: chat,
          text,
          mentions: mentions.length ? mentions : undefined,
          linkPreview: b.linkPreview !== false,
          quotedMessageId: this.quotedId(s, b.quoted),
        });
      } catch (e) {
        return this.sendError(id, chat, e);
      }
      return s.sentRecord(r.messageId, chat, { conversation: text }, 'conversation', r.timestamp);
    }, { large: true });

    this.on('POST', '/message/sendMedia/:instance', async (c) => {
      const b = c.body as unknown as SendMediaBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      const chat = toChatId(String(b.number || ''));
      if (!chat) throw new HttpError(400, 'number required');
      const type: MediaType = (['image', 'video', 'audio', 'document'] as const).includes(b.mediatype as MediaType) ? (b.mediatype as MediaType) : 'document';
      const input = this.mediaInput(String(b.media || ''), String(b.mimetype || ''));
      const fileName = String(b.fileName || '') || undefined;
      const caption = type === 'audio' ? undefined : String(b.caption || '') || undefined;
      await this.typing(id, chat, Number(b.delay) || 0);
      let r: OwaSendResult;
      try {
        r = await this.d.owa.sendMedia(id, type, { chatId: chat, ...input, filename: fileName, caption, quotedMessageId: this.quotedId(s, b.quoted) });
      } catch (e) {
        return this.sendError(id, chat, e);
      }
      const field = `${type}Message` as 'imageMessage' | 'videoMessage' | 'audioMessage' | 'documentMessage';
      const msg: EvoMessage = { [field]: { caption, mimetype: input.mimetype, fileName } };
      return s.sentRecord(r.messageId, chat, msg, field, r.timestamp);
    }, { large: true });

    this.on('POST', '/message/sendWhatsAppAudio/:instance', async (c) => {
      const b = c.body as unknown as SendAudioBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      const chat = toChatId(String(b.number || ''));
      if (!chat) throw new HttpError(400, 'number required');
      const input = this.mediaInput(String(b.audio || ''), '');
      await this.typing(id, chat, Number(b.delay) || 0, 'recording');
      let r: OwaSendResult;
      try {
        r = await this.d.owa.sendMedia(id, 'audio', { chatId: chat, ...input, ptt: true, quotedMessageId: this.quotedId(s, b.quoted) });
      } catch (e) {
        return this.sendError(id, chat, e);
      }
      return s.sentRecord(r.messageId, chat, { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } }, 'audioMessage', r.timestamp);
    }, { large: true });

    this.on('POST', '/message/sendReaction/:instance', async (c) => {
      const b = c.body as unknown as ReactionBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      if (!b.key?.id || !b.key?.remoteJid) throw new HttpError(400, 'key.remoteJid and key.id required');
      await this.d.owa.react(id, { chatId: toChatId(b.key.remoteJid), messageId: s.resolveId(b.key), emoji: String(b.reaction ?? '') });
      return { key: { ...b.key, fromMe: true }, message: { reactionMessage: { key: b.key, text: String(b.reaction ?? '') } }, status: 'PENDING' };
    });

    this.on('POST', '/message/sendStatus/:instance', async (c) => {
      const b = c.body as unknown as SendStatusBody;
      const id = await this.instanceOf(c).need();
      let r: { statusId: string };
      if (b.type === 'text') r = await this.d.owa.statusText(id, { text: String(b.content || ''), backgroundColor: b.backgroundColor, font: b.font });
      else if (b.type === 'image' || b.type === 'video') r = await this.d.owa.statusMedia(id, b.type, this.mediaInput(String(b.content || ''), ''), b.caption);
      else throw new HttpError(400, 'OpenWA status supports text, image and video');
      return { status: 'PENDING', key: { remoteJid: 'status@broadcast', fromMe: true, id: parseMessageId(r.statusId).id } };
    }, { large: true });

    /* Chat */
    this.on('POST', '/chat/markMessageAsRead/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const keys = (Array.isArray(c.body.readMessages) ? c.body.readMessages : []) as Array<{ remoteJid?: string; id?: string; fromMe?: boolean; participant?: string }>;
      const byChat = new Map<string, string[]>();
      for (const k of keys) {
        const chat = toChatId(String(k?.remoteJid || ''));
        if (!chat || !k.id) continue;
        byChat.set(chat, [...(byChat.get(chat) || []), s.resolveId({ ...k, id: k.id })]);
      }
      for (const [chat, ids] of byChat) await this.d.owa.read(id, chat, ids).catch(() => null);
      return { message: 'Read messages', read: 'success' };
    });

    this.on('POST', '/chat/sendPresence/:instance', async (c) => {
      const id = await this.instanceOf(c).need();
      const chat = toChatId(String(c.body.number || ''));
      const presence = String(c.body.presence || 'composing');
      if (presence === 'composing' || presence === 'recording') {
        await this.typing(id, chat, Math.min(Number(c.body.delay) || 0, 60000), presence === 'recording' ? 'recording' : 'typing');
      } else if (presence === 'paused') {
        await this.d.owa.typing(id, chat, 'paused').catch(() => null);
      }
      return { presence };
    });

    this.on('POST', '/chat/fetchProfilePictureUrl/:instance', async (c) => {
      const id = await this.instanceOf(c).need();
      const chat = toChatId(String(c.body.number || ''));
      const r = await this.d.owa.picture(id, chat).catch(() => null);
      return { wuid: toJid(chat), profilePictureUrl: r?.url || null };
    });

    this.on('POST', '/chat/whatsappNumbers/:instance', async (c) => {
      const id = await this.instanceOf(c).need();
      const nums = (Array.isArray(c.body.numbers) ? c.body.numbers : []).map(String).slice(0, 200);
      const out = [];
      for (const n of nums) {
        const digits = n.includes('@') ? n.split('@')[0] : n.replace(/\D/g, '');
        const st = await this.d.owa.check(id, digits).catch(() => null);
        out.push({ exists: !!st?.exists, jid: toJid(st?.whatsappId || toChatId(n)), number: n });
      }
      return out;
    });

    this.on('POST', '/chat/getBase64FromMediaMessage/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const key = ((c.body.message as Json)?.key || {}) as { id?: string; remoteJid?: string; fromMe?: boolean; participant?: string };
      if (!key.id) throw new HttpError(400, 'message.key.id required');
      const full = s.resolveId({ ...key, id: key.id });
      const chat = toChatId(key.remoteJid || '') || toChatId(parseMessageId(full).remoteJid);
      if (!chat) throw new HttpError(400, 'message.key.remoteJid required');
      const buf = await this.d.owa.media(id, chat, full);
      const msg = (c.body.message || {}) as { message?: EvoMessage; messageType?: string };
      const inner = msg.message || {};
      const m = inner.imageMessage || inner.videoMessage || inner.audioMessage || inner.documentMessage || inner.stickerMessage || {};
      return {
        mediaType: msg.messageType || '',
        fileName: m.fileName || '',
        size: { fileLength: buf.length },
        mimetype: m.mimetype || 'application/octet-stream',
        base64: buf.toString('base64'),
      };
    });

    this.on('POST', '/chat/findChats/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const chats = await this.d.owa.chats(id);
      return chats
        .filter((ch) => ch.id !== 'status@broadcast')
        .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0))
        .map((ch) => ({
          id: toJid(ch.id),
          remoteJid: toJid(ch.id),
          pushName: ch.name || null,
          profilePicUrl: null,
          updatedAt: new Date((Number(ch.timestamp) || 0) * 1000).toISOString(),
          unreadCount: Number(ch.unreadCount) || 0,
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
      const chats = jid
        ? [toChatId(jid)]
        : (await this.d.owa.chats(id, 30)).filter((ch) => ch.id !== 'status@broadcast').map((ch) => ch.id);
      let list: OwaMessage[] = [];
      for (const chat of chats) {
        const msgs = await this.d.owa.history(id, chat, Math.min(1000, page * limit)).catch(() => [] as OwaMessage[]);
        list = list.concat(msgs);
      }
      list.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
      for (const m of list) s.remember(String(m.id));
      const records = list.slice((page - 1) * limit, page * limit).map((m) => toRecord(m, s.name));
      return { messages: { total: list.length, pages: Math.ceil(list.length / limit), currentPage: page, records } };
    });

    this.on('POST', '/chat/updateMessage/:instance', async (c) => {
      const b = c.body as unknown as UpdateMessageBody;
      const s = this.instanceOf(c);
      const id = await s.need();
      if (!b.key?.id) throw new HttpError(400, 'key.id required');
      const remoteJid = b.key.remoteJid || toJid(toChatId(String(b.number || '')));
      const full = s.resolveId({ ...b.key, remoteJid, fromMe: b.key.fromMe !== false });
      await this.d.owa.edit(id, { chatId: toChatId(remoteJid), messageId: full, body: String(b.text ?? '') });
      const key = { ...parseMessageId(full), remoteJid, fromMe: true };
      return { key, message: { protocolMessage: { type: 'MESSAGE_EDIT', key, editedMessage: { conversation: String(b.text ?? '') } } }, status: 'PENDING' };
    });

    this.on('DELETE', '/chat/deleteMessageForEveryone/:instance', async (c) => {
      const s = this.instanceOf(c);
      const id = await s.need();
      const b = c.body as { id?: string; remoteJid?: string; fromMe?: boolean; participant?: string };
      if (!b.id || !b.remoteJid) throw new HttpError(400, 'id and remoteJid required');
      const full = s.resolveId({ id: b.id, remoteJid: b.remoteJid, fromMe: b.fromMe !== false, participant: b.participant });
      const r = await this.d.owa.del(id, { chatId: toChatId(b.remoteJid), messageId: full, forEveryone: true });
      if (!r.success) throw new HttpError(400, 'Message was not deleted');
      return { key: { ...parseMessageId(full), remoteJid: b.remoteJid }, status: 'SUCCESS' };
    });

    /* Groups */
    const groupRow = (g: OwaGroupInfo | { id: string; name: string }, withP: boolean): GroupRow => {
      const info = g as Partial<OwaGroupInfo>;
      const parts = info.participants || [];
      return {
        id: g.id,
        subject: g.name || '',
        subjectOwner: info.owner ? toJid(info.owner) : null,
        size: parts.length,
        creation: info.createdAt || null,
        desc: info.description || null,
        announce: !!(info.announce ?? info.isAnnounce),
        restrict: !!info.locked,
        ...(withP ? { participants: parts.map((p) => ({ id: toJid(p.id), admin: p.isSuperAdmin ? ('superadmin' as const) : p.isAdmin ? ('admin' as const) : null })) } : {}),
      };
    };

    this.on('GET', '/group/fetchAllGroups/:instance', async (c) => {
      const id = await this.instanceOf(c).need();
      const withP = c.query.get('getParticipants') === 'true';
      const list = await this.d.owa.groups(id);
      const out: GroupRow[] = [];
      for (const g of list) {
        // Member counts and the announce flag come from the group's own route.
        const info = await this.d.owa.group(id, g.id).catch(() => null);
        out.push(groupRow(info || g, withP));
      }
      return out;
    });

    this.on('GET', '/group/findGroupInfos/:instance', async (c) => {
      const id = await this.instanceOf(c).need();
      const gid = String(c.query.get('groupJid') || '');
      if (!gid.endsWith('@g.us')) throw new HttpError(400, 'groupJid required');
      return groupRow(await this.d.owa.group(id, gid), true);
    });

    /* Bridge status (not Evolution) */
    this.on('GET', '/flxo/status', async (c) => {
      if (!c.global) throw new HttpError(401, 'Unauthorized');
      return {
        version: VERSION,
        engine: this.engine || null,
        instances: Object.keys(this.d.store.instances).map((n) => ({
          ...this.session(n).row(),
          webhookPending: this.d.hooks.pending(n),
          webhookLast: this.d.hooks.lastDelivery(n),
        })),
      };
    });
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
