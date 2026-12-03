import { HttpError } from '../contract.ts';

/*
 * Typed client for the GOWA REST API (go-whatsapp-web-multidevice, https://github.com/aldinokemal/go-whatsapp-web-multidevice, MIT).
 * Shapes follow its docs/openapi.yaml (v8/v9). Every answer is { code, message, results }; device scoped calls
 * carry X-Device-Id. Auth is HTTP basic (APP_BASIC_AUTH). Only the routes this bridge uses are typed.
 */

export type DeviceState = 'disconnected' | 'connecting' | 'connected' | 'logged_in';

export interface GowaDevice {
  id: string;
  phone_number?: string;
  display_name?: string;
  state: DeviceState;
  jid?: string;
  created_at?: string;
}

export interface GowaDeviceStatus {
  device_id?: string;
  is_connected: boolean;
  is_logged_in: boolean;
  jid?: string;
}

export interface GowaSendResult {
  message_id: string;
  status?: string;
}

export interface GowaChat {
  jid: string;
  name?: string;
  last_message_time?: string;
  archived?: boolean;
}

/** Stored message (GET /chat/{jid}/messages). */
export interface GowaChatMessage {
  id: string;
  chat_jid: string;
  sender_jid?: string;
  sender_display_name?: string;
  content?: string;
  timestamp: string;
  is_from_me: boolean;
  media_type?: string;
  filename?: string;
  url?: string;
  file_length?: number;
}

export interface GowaGroupParticipant {
  JID: string;
  PhoneNumber?: string;
  LID?: string;
  IsAdmin?: boolean;
  IsSuperAdmin?: boolean;
  DisplayName?: string;
}

/** whatsmeow GroupInfo (GET /user/my/groups items, GET /group/info). */
export interface GowaGroup {
  JID: string;
  OwnerJID?: string;
  OwnerPN?: string;
  Name?: string;
  Topic?: string;
  GroupCreated?: string;
  ParticipantCount?: number;
  Participants?: GowaGroupParticipant[];
  IsLocked?: boolean;
  IsAnnounce?: boolean;
}

export interface GowaDownload {
  message_id?: string;
  media_type?: string;
  filename?: string;
  file_path?: string;
  file_url?: string;
  file_size?: number;
}

/** Events the bridge subscribes the device webhook to. */
export const GOWA_EVENTS = [
  'message',
  'message.reaction',
  'message.revoked',
  'message.edited',
  'message.ack',
  'message.deleted',
  'chat_presence',
  'presence',
  'device.logged_out',
  'device.temporary_ban',
  'device.reachout_timelock',
] as const;

/** Body GOWA POSTs to a webhook (X-Hub-Signature-256: sha256=<hmac>). */
export interface GowaWebhookBody {
  event: string;
  /** Account jid of the device. */
  device_id?: string;
  /** Device slot id (our instance name). */
  session_id?: string;
  timestamp?: string;
  payload: Record<string, unknown>;
}

/** Media for a send call: a public URL GOWA fetches itself, or the file. */
export interface GowaFile {
  url?: string;
  data?: Buffer;
  fileName?: string;
  mimetype?: string;
}

export type HttpFetch = typeof fetch;

interface Envelope<T> {
  code?: string;
  message?: string;
  results: T;
}

export class Gowa {
  base: string;
  private auth: string;
  private f: HttpFetch;

  /** credentials: "user:password" from APP_BASIC_AUTH, or "" when GOWA runs without auth. */
  constructor(base: string, credentials: string, f: HttpFetch = fetch) {
    this.base = base.replace(/\/$/, '');
    this.auth = credentials ? 'Basic ' + Buffer.from(credentials).toString('base64') : '';
    this.f = f;
  }

  async req<T>(method: string, path: string, opt: { device?: string; json?: unknown; form?: FormData; timeoutMs?: number } = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.auth) headers.Authorization = this.auth;
    if (opt.device) headers['X-Device-Id'] = opt.device;
    let body: string | FormData | undefined;
    if (opt.form) body = opt.form;
    else if (opt.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opt.json);
    }
    let r: Response;
    try {
      r = await this.f(this.base + path, { method, headers, body, signal: AbortSignal.timeout(opt.timeoutMs ?? 60000) });
    } catch (e) {
      throw new HttpError(502, `GOWA is not reachable: ${(e as Error).message}`);
    }
    const text = await r.text();
    let j: unknown = null;
    try {
      j = text ? JSON.parse(text) : null;
    } catch {
      j = text;
    }
    if (!r.ok) {
      const o = (j && typeof j === 'object' ? j : {}) as { message?: unknown; code?: unknown };
      const msg = String(o.message || text || r.statusText);
      throw new HttpError(r.status === 401 || r.status === 403 ? 502 : r.status, `GOWA HTTP ${r.status}: ${msg}`.slice(0, 600), String(o.code || ''));
    }
    return ((j as Envelope<T>)?.results ?? (j as T)) as T;
  }

  /** A file GOWA serves under /statics (QR images, downloaded media). Takes "statics/…" or a full URL. */
  async file(pathOrUrl: string, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
    let p = String(pathOrUrl || '');
    if (/^https?:\/\//i.test(p)) p = new URL(p).pathname;
    const i = p.indexOf('statics/');
    if (i < 0) throw new HttpError(400, 'Not a GOWA file');
    let r: Response;
    try {
      r = await this.f(`${this.base}/${p.slice(i)}`, { signal: AbortSignal.timeout(120000), headers: this.auth ? { Authorization: this.auth } : {} });
    } catch (e) {
      throw new HttpError(502, `GOWA is not reachable: ${(e as Error).message}`);
    }
    if (!r.ok) throw new HttpError(r.status === 404 ? 404 : 502, `GOWA file HTTP ${r.status}`);
    const len = Number(r.headers.get('content-length') || 0);
    if (len > maxBytes) throw new HttpError(413, 'Media too large');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > maxBytes) throw new HttpError(413, 'Media too large');
    return buf;
  }

  private dev(id: string) {
    return `/devices/${encodeURIComponent(id)}`;
  }

  /* devices */
  device = (id: string) => this.req<GowaDevice>('GET', this.dev(id));
  createDevice = (id: string, hook: { url: string; secret: string }) =>
    this.req<GowaDevice>('POST', '/devices', { json: { device_id: id, webhook_url: hook.url, webhook_secret: hook.secret, webhook_events: GOWA_EVENTS.join(',') } });
  removeDevice = (id: string) => this.req<unknown>('DELETE', this.dev(id));
  setHook = (id: string, hook: { url: string; secret: string }) =>
    this.req<unknown>('PATCH', `${this.dev(id)}/webhook`, { json: { webhook_url: hook.url, webhook_secret: hook.secret, webhook_events: GOWA_EVENTS.join(',') } });
  login = (id: string) => this.req<{ qr_link: string; qr_duration?: number }>('GET', `${this.dev(id)}/login`);
  loginCode = (id: string, phone: string) => this.req<{ pair_code: string }>('POST', `${this.dev(id)}/login/code?phone=${encodeURIComponent(phone)}`);
  logout = (id: string) => this.req<unknown>('POST', `${this.dev(id)}/logout`);
  reconnect = (id: string) => this.req<unknown>('POST', `${this.dev(id)}/reconnect`);
  /** Connection flags and the account jid of a device. */
  status = (id: string) => this.req<GowaDeviceStatus>('GET', '/app/status', { device: id });
  info = () => this.req<{ version?: string }>('GET', '/app/info');

  /* send */
  sendText = (id: string, b: { phone: string; message: string; reply_message_id?: string; mentions?: string[] }) =>
    this.req<GowaSendResult>('POST', '/send/message', { device: id, json: b });

  /** /send/image, /send/video, /send/audio, /send/file (multipart, the file or its *_url). */
  async sendFile(
    id: string,
    kind: 'image' | 'video' | 'audio' | 'file',
    b: { phone: string; file: GowaFile; caption?: string; ptt?: boolean; reply_message_id?: string },
  ): Promise<GowaSendResult> {
    const form = new FormData();
    form.set('phone', b.phone);
    if (b.caption && kind !== 'audio') form.set('caption', b.caption);
    if (b.reply_message_id) form.set('reply_message_id', b.reply_message_id);
    if (kind === 'audio' && b.ptt) form.set('ptt', 'true');
    if (b.file.data) {
      const blob = new Blob([new Uint8Array(b.file.data)], { type: b.file.mimetype || 'application/octet-stream' });
      form.set(kind, blob, b.file.fileName || kind);
    } else if (b.file.url) form.set(`${kind}_url`, b.file.url);
    else throw new HttpError(400, 'media required');
    return this.req<GowaSendResult>('POST', `/send/${kind}`, { device: id, form, timeoutMs: 180000 });
  }

  /* messages */
  react = (id: string, messageId: string, b: { phone: string; emoji: string }) => this.req<GowaSendResult>('POST', `/message/${encodeURIComponent(messageId)}/reaction`, { device: id, json: b });
  update = (id: string, messageId: string, b: { phone: string; message: string }) => this.req<GowaSendResult>('POST', `/message/${encodeURIComponent(messageId)}/update`, { device: id, json: b });
  revoke = (id: string, messageId: string, b: { phone: string }) => this.req<GowaSendResult>('POST', `/message/${encodeURIComponent(messageId)}/revoke`, { device: id, json: b });
  read = (id: string, messageId: string, b: { phone: string }) => this.req<GowaSendResult>('POST', `/message/${encodeURIComponent(messageId)}/read`, { device: id, json: b });
  download = (id: string, messageId: string, phone: string) =>
    this.req<GowaDownload>('GET', `/message/${encodeURIComponent(messageId)}/download?phone=${encodeURIComponent(phone)}`, { device: id, timeoutMs: 120000 });

  /* chats, users, groups */
  chatPresence = (id: string, b: { phone: string; action: 'start' | 'stop' }) => this.req<unknown>('POST', '/send/chat-presence', { device: id, json: b });
  chats = (id: string, limit: number) => this.req<{ data: GowaChat[] }>('GET', `/chats?limit=${limit}&offset=0`, { device: id });
  messages = (id: string, chat: string, limit: number) =>
    this.req<{ data: GowaChatMessage[] }>('GET', `/chat/${encodeURIComponent(chat)}/messages?limit=${limit}&offset=0`, { device: id, timeoutMs: 120000 });
  check = (id: string, phone: string) => this.req<{ is_on_whatsapp: boolean }>('GET', `/user/check?phone=${encodeURIComponent(phone)}`, { device: id });
  avatar = (id: string, phone: string) => this.req<{ url?: string }>('GET', `/user/avatar?phone=${encodeURIComponent(phone)}&is_preview=false`, { device: id });
  myGroups = (id: string) => this.req<{ data: GowaGroup[] }>('GET', '/user/my/groups', { device: id, timeoutMs: 120000 });
  disappearing = (id: string, chat: string, seconds: number) =>
    this.req<unknown>('POST', `/chat/${encodeURIComponent(chat)}/disappearing`, { device: id, json: { timer_seconds: seconds } });
  groupInfo = (id: string, gid: string) => this.req<GowaGroup>('GET', `/group/info?group_id=${encodeURIComponent(gid)}`, { device: id });
}
