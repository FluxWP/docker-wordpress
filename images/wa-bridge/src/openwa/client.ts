import { HttpError } from '../contract.ts';

/*
 * Typed client for the OpenWA REST API (https://github.com/rmyndharis/OpenWA, MIT).
 * Shapes follow OpenWA's openapi.json (0.34). Only the routes this bridge uses are typed.
 */

export type SessionStatus = 'created' | 'initializing' | 'qr_ready' | 'authenticating' | 'ready' | 'disconnected' | 'action_required' | 'failed';

export interface OwaSession {
  id: string;
  name: string;
  status: SessionStatus;
  phone?: string;
  pushName?: string;
  connectedAt?: string;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  restriction?: Array<{ kind: string; code: string; expiresAt?: string }>;
}

export type OwaMessageType =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'voice'
  | 'document'
  | 'sticker'
  | 'location'
  | 'contact'
  | 'poll'
  | 'call'
  | 'revoked'
  | 'order'
  | 'product'
  | 'masked'
  | 'unknown';

/** Message object of message.received / message.sent webhooks and of the history route. */
export interface OwaMessage {
  id: string;
  from: string;
  to: string;
  chatId: string;
  body: string;
  type: OwaMessageType | string;
  timestamp: number;
  fromMe: boolean;
  isGroup: boolean;
  author?: string;
  senderPhone?: string;
  mentionedIds?: string[];
  caption?: string;
  /** The sender's contact (name, pushName); full details only with WEBHOOK_CONTACT_DETAILS=true. */
  contact?: { id?: string; number?: string; name?: string; pushName?: string; shortName?: string };
  media?: { mimetype: string; filename?: string; data?: string; omitted?: boolean; sizeBytes?: number };
  quotedMessage?: { id: string; body: string };
  poll?: { name: string; options: Array<string | { name?: string }>; allowMultipleAnswers: boolean };
  location?: { latitude: number; longitude: number; description?: string; address?: string };
  ack?: number;
  status?: string;
}

export interface OwaChat {
  id: string;
  name: string;
  phone?: string;
  isGroup: boolean;
  unreadCount: number;
  timestamp: number;
}

export interface OwaGroupInfo {
  id: string;
  name: string;
  description?: string;
  owner?: string;
  createdAt?: number;
  participants: Array<{ id: string; number: string; name?: string; isAdmin: boolean; isSuperAdmin: boolean }>;
  announce?: boolean;
  isAnnounce?: boolean;
  locked?: boolean;
}

export interface OwaSendResult {
  messageId: string;
  timestamp: number;
}

export interface OwaMediaInput {
  url?: string;
  base64?: string;
  mimetype?: string;
  filename?: string;
  caption?: string;
}

export const OWA_EVENTS = [
  'message.received',
  'message.sent',
  'message.ack',
  'message.failed',
  'message.revoked',
  'message.reaction',
  'message.edited',
  'session.status',
  'session.qr',
  'session.authenticated',
  'session.disconnected',
  'presence.update',
] as const;
export type OwaEvent = (typeof OWA_EVENTS)[number];

/** Body OpenWA POSTs to a webhook. */
export interface OwaWebhookBody {
  event: OwaEvent | 'test' | string;
  timestamp: string;
  sessionId: string;
  idempotencyKey?: string;
  deliveryId?: string;
  data: Record<string, unknown>;
}

export type HttpFetch = typeof fetch;

export class OpenWa {
  base: string;
  key: string;
  private f: HttpFetch;

  constructor(base: string, key: string, f: HttpFetch = fetch) {
    this.base = base.replace(/\/$/, '');
    this.key = key;
    this.f = f;
  }

  async req<T>(method: string, path: string, body?: unknown, opt: { raw?: boolean; timeoutMs?: number } = {}): Promise<T> {
    let r: Response;
    try {
      r = await this.f(this.base + path, {
        method,
        headers: { 'X-API-Key': this.key, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(opt.timeoutMs ?? 60000),
      });
    } catch (e) {
      throw new HttpError(502, `OpenWA is not reachable: ${(e as Error).message}`);
    }
    if (opt.raw && r.ok) return Buffer.from(await r.arrayBuffer()) as T;
    const text = await r.text();
    let j: unknown = null;
    try {
      j = text ? JSON.parse(text) : null;
    } catch {
      j = text;
    }
    if (!r.ok) {
      const o = (j && typeof j === 'object' ? j : {}) as { message?: unknown; error?: unknown; code?: unknown };
      const msg = Array.isArray(o.message) ? o.message.join(' ') : String(o.message || o.error || text || r.statusText);
      throw new HttpError(r.status === 401 || r.status === 403 ? 502 : r.status, `OpenWA HTTP ${r.status}: ${msg}`.slice(0, 600), String(o.code || ''));
    }
    return j as T;
  }

  sid(id: string) {
    return `/api/sessions/${encodeURIComponent(id)}`;
  }

  /* sessions */
  findSession = async (name: string) => (await this.req<OwaSession[]>('GET', `/api/sessions?name=${encodeURIComponent(name)}`)).find((s) => s.name === name) || null;
  listSessions = () => this.req<OwaSession[]>('GET', '/api/sessions?limit=200');
  getSession = (id: string) => this.req<OwaSession>('GET', this.sid(id));
  createSession = (name: string) => this.req<OwaSession>('POST', '/api/sessions', { name });
  start = (id: string) => this.req<OwaSession>('POST', `${this.sid(id)}/start`);
  stop = (id: string) => this.req<OwaSession>('POST', `${this.sid(id)}/stop`);
  logout = (id: string) => this.req<OwaSession>('POST', `${this.sid(id)}/logout`);
  remove = (id: string) => this.req<unknown>('DELETE', this.sid(id));
  qr = (id: string) => this.req<{ qrCode: string; status: SessionStatus }>('GET', `${this.sid(id)}/qr`);
  pairingCode = (id: string, phoneNumber: string) => this.req<{ pairingCode: string; status: string }>('POST', `${this.sid(id)}/pairing-code`, { phoneNumber });
  engine = () => this.req<{ engineType: string }>('GET', '/api/infra/engines/current');

  /* webhooks */
  hooks = (id: string) => this.req<Array<{ id: string; url: string; events: string[]; active: boolean }>>('GET', `${this.sid(id)}/webhooks`);
  addHook = (id: string, url: string, secret: string) => this.req<{ id: string }>('POST', `${this.sid(id)}/webhooks`, { url, secret, events: [...OWA_EVENTS] });
  updateHook = (id: string, hookId: string, url: string, secret: string) =>
    this.req<{ id: string }>('PUT', `${this.sid(id)}/webhooks/${encodeURIComponent(hookId)}`, { url, secret, events: [...OWA_EVENTS] });

  /* messages */
  sendText = (id: string, b: { chatId: string; text: string; mentions?: string[]; linkPreview?: boolean; quotedMessageId?: string }) =>
    this.req<OwaSendResult>('POST', `${this.sid(id)}/messages/send-text`, b);
  sendMedia = (id: string, kind: 'image' | 'video' | 'audio' | 'document', b: OwaMediaInput & { chatId: string; quotedMessageId?: string; ptt?: boolean }) =>
    this.req<OwaSendResult>('POST', `${this.sid(id)}/messages/send-${kind}`, b, { timeoutMs: 180000 });
  react = (id: string, b: { chatId: string; messageId: string; emoji: string }) => this.req<{ success: boolean }>('POST', `${this.sid(id)}/messages/react`, b);
  edit = (id: string, b: { chatId: string; messageId: string; body: string }) => this.req<OwaSendResult>('POST', `${this.sid(id)}/messages/edit`, b);
  del = (id: string, b: { chatId: string; messageId: string; forEveryone: boolean }) => this.req<{ success: boolean }>('POST', `${this.sid(id)}/messages/delete`, b);
  history = (id: string, chatId: string, limit: number) =>
    this.req<OwaMessage[]>('GET', `${this.sid(id)}/messages/${encodeURIComponent(chatId)}/history?limit=${limit}`, undefined, { timeoutMs: 120000 });
  media = (id: string, chatId: string, messageId: string) =>
    this.req<Buffer>('GET', `${this.sid(id)}/messages/${encodeURIComponent(chatId)}/${encodeURIComponent(messageId)}/media`, undefined, { raw: true, timeoutMs: 120000 });

  /* chats, contacts, groups */
  read = (id: string, chatId: string, messageIds: string[]) => this.req<{ success: boolean }>('POST', `${this.sid(id)}/chats/read`, { chatId, messageIds });
  typing = (id: string, chatId: string, state: 'typing' | 'recording' | 'paused') => this.req<{ success: boolean }>('POST', `${this.sid(id)}/chats/typing`, { chatId, state });
  chats = (id: string, limit = 500) => this.req<OwaChat[]>('GET', `${this.sid(id)}/chats?limit=${limit}`);
  check = (id: string, number: string) => this.req<{ number: string; exists: boolean; whatsappId: string }>('GET', `${this.sid(id)}/contacts/check/${encodeURIComponent(number)}`);
  picture = (id: string, contactId: string) => this.req<{ url: string }>('GET', `${this.sid(id)}/contacts/${encodeURIComponent(contactId)}/profile-picture`);
  groups = (id: string) => this.req<Array<{ id: string; name: string }>>('GET', `${this.sid(id)}/groups?limit=500`);
  group = (id: string, gid: string) => this.req<OwaGroupInfo>('GET', `${this.sid(id)}/groups/${encodeURIComponent(gid)}`);

  /* status (stories) */
  statusText = (id: string, b: { text: string; backgroundColor?: string; font?: number }) => this.req<{ statusId: string }>('POST', `${this.sid(id)}/status/send-text`, b);
  statusMedia = (id: string, kind: 'image' | 'video', media: OwaMediaInput, caption?: string) =>
    this.req<{ statusId: string }>('POST', `${this.sid(id)}/status/send-${kind}`, { [kind]: media, caption }, { timeoutMs: 180000 });
}
