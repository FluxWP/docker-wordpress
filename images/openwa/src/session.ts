import type { ConnectionState, EvoMessage, EvoMessageRecord, InstanceRow, MessageKey, WebhookEvent, WebhookEventMap } from './contract.ts';
import { HttpError } from './contract.ts';
import type { InstanceConfig, Settings, Store } from './config.ts';
import { MEDIA_TYPES, evoStatus, keyOf, parseMessageId, serializeKey, toJid, toRecord } from './convert.ts';
import type { OpenWa, OwaMessage, OwaSession, SessionStatus } from './openwa.ts';
import type { WebhookQueue } from './webhook.ts';

/*
 * One Evolution instance = one OpenWA session (same name). OpenWA keeps the WhatsApp login, the
 * browser profile and the message store; this side keeps the instance token, the Evolution webhook
 * and a short id → OpenWA id map so calls that only carry key.id still reach the right message.
 */

export function mapState(s: SessionStatus | string): ConnectionState {
  if (s === 'ready') return 'open';
  if (s === 'initializing' || s === 'qr_ready' || s === 'authenticating') return 'connecting';
  return 'close';
}

const MAX_WEBHOOK_MEDIA = 16 * 1024 * 1024;

export interface SessionDeps {
  settings: Settings;
  store: Store;
  hooks: WebhookQueue;
  owa: OpenWa;
  engine: () => string;
}

export class Session {
  readonly name: string;
  state: ConnectionState = 'close';
  qr = '';
  pairingCode = '';
  pairNumber = '';
  me: { jid: string; name: string } | null = null;
  lastError = '';
  connectedAt = 0;
  private sentIds = new Set<string>();
  private ids = new Map<string, string>();
  private d: SessionDeps;

  constructor(name: string, deps: SessionDeps) {
    this.name = name;
    this.d = deps;
  }

  get conf(): InstanceConfig {
    return this.d.store.instances[this.name];
  }

  private get owa(): OpenWa {
    return this.d.owa;
  }

  /** OpenWA session id; creates the OpenWA session and its webhook on first use. */
  async sid(): Promise<string> {
    const c = this.conf;
    if (c.sessionId) return c.sessionId;
    const s = (await this.owa.findSession(this.name)) || (await this.owa.createSession(this.name));
    c.sessionId = s.id;
    this.d.store.save();
    await this.ensureHook().catch((e: Error) => console.warn(`[${this.name}] OpenWA webhook: ${e.message}`));
    this.apply(s);
    return s.id;
  }

  /** Points the OpenWA session's webhook at this bridge (idempotent). */
  async ensureHook(): Promise<void> {
    const id = await this.sid();
    const url = `${this.d.settings.selfUrl.replace(/\/$/, '')}/openwa/events`;
    const list = await this.owa.hooks(id).catch(() => []);
    const mine = list.find((h) => h.id === this.conf.owaHookId) || list.find((h) => h.url === url);
    const hook = mine ? await this.owa.updateHook(id, mine.id, url, this.d.settings.hookSecret) : await this.owa.addHook(id, url, this.d.settings.hookSecret);
    this.conf.owaHookId = hook.id;
    this.d.store.save();
  }

  /** Session row from OpenWA → local state. */
  apply(s: Pick<OwaSession, 'status' | 'phone' | 'pushName' | 'lastError' | 'connectedAt'>): void {
    if (s.phone || s.pushName) {
      const digits = String(s.phone || '').replace(/\D/g, '');
      this.me = { jid: digits ? `${digits}@s.whatsapp.net` : this.me?.jid || '', name: String(s.pushName || this.me?.name || '') };
    }
    if (s.lastError) this.lastError = s.lastError;
    if (s.connectedAt) this.connectedAt = Date.parse(s.connectedAt) || this.connectedAt;
    this.setState(mapState(s.status));
  }

  async refresh(): Promise<void> {
    const id = this.conf.sessionId;
    if (!id) return;
    try {
      this.apply(await this.owa.getSession(id));
    } catch (e) {
      if ((e as HttpError).status === 404) {
        delete this.conf.sessionId;
        delete this.conf.owaHookId;
        this.d.store.save();
        this.setState('close');
      }
    }
  }

  setState(next: ConnectionState): void {
    if (next === 'open') {
      this.qr = '';
      this.pairingCode = '';
    }
    if (next === this.state) return;
    this.state = next;
    this.emit('connection.update', { instance: this.name, state: next, wuid: this.me?.jid || undefined, profileName: this.me?.name || undefined });
  }

  /** Starts the session; with a number asks for a pairing code instead of a QR. */
  async connect(number = ''): Promise<void> {
    const id = await this.sid();
    const digits = String(number || '').replace(/\D/g, '');
    if (digits !== this.pairNumber) this.pairingCode = '';
    this.pairNumber = digits;
    const s = await this.owa.getSession(id);
    if (s.status === 'ready') return this.apply(s);
    if (!['initializing', 'qr_ready', 'authenticating'].includes(s.status)) this.apply(await this.owa.start(id));
    for (let n = 0; n < 100; n++) {
      const cur = await this.owa.getSession(id);
      this.apply(cur);
      if (cur.status === 'ready') return;
      if (cur.status === 'qr_ready' || cur.status === 'authenticating') {
        if (digits && !this.pairingCode) {
          const p = await this.owa.pairingCode(id, digits).catch((e: Error) => {
            this.lastError = e.message;
            return null;
          });
          if (p?.pairingCode) this.pairingCode = p.pairingCode;
        }
        const q = await this.owa.qr(id).catch(() => null);
        if (q?.qrCode) this.qr = q.qrCode;
        if (this.qr || this.pairingCode) return;
      }
      if (cur.status === 'failed' || cur.status === 'action_required') throw new HttpError(400, cur.lastError || `OpenWA session is ${cur.status}`);
      await new Promise((ok) => setTimeout(ok, 250));
    }
  }

  async restart(): Promise<void> {
    const id = await this.sid();
    await this.owa.stop(id).catch(() => null);
    this.apply(await this.owa.start(id));
  }

  async logout(): Promise<void> {
    const id = this.conf.sessionId;
    if (id) this.apply(await this.owa.logout(id));
    this.me = null;
    this.setState('close');
  }

  async destroy(): Promise<void> {
    const id = this.conf.sessionId;
    if (id) await this.owa.remove(id).catch((e: HttpError) => (e.status === 404 ? null : Promise.reject(e)));
  }

  /** OpenWA session id of a connected number, or 400. */
  async need(): Promise<string> {
    const id = await this.sid();
    if (this.state !== 'open') {
      await this.refresh();
      if ((this.state as ConnectionState) !== 'open') throw new HttpError(400, `The "${this.name}" instance is not connected`);
    }
    return id;
  }

  /* ---------- ids ---------- */

  remember(full: string): void {
    const short = parseMessageId(full).id;
    if (!short || short === full) return;
    this.ids.set(short, full);
    if (this.ids.size > 5000) this.ids.delete(this.ids.keys().next().value as string);
  }

  /** OpenWA message id for an Evolution key. */
  resolveId(key: Partial<MessageKey> & { id: string }): string {
    const seen = this.ids.get(key.id);
    if (seen) return seen;
    return this.d.engine() === 'baileys' ? key.id : serializeKey(key);
  }

  markSent(full: string): void {
    this.remember(full);
    this.sentIds.add(parseMessageId(full).id);
    if (this.sentIds.size > 2000) this.sentIds.delete(this.sentIds.values().next().value as string);
  }

  sentRecord(full: string, chatId: string, message: EvoMessage, messageType: string, timestamp?: number): EvoMessageRecord {
    this.markSent(full);
    const key = parseMessageId(full);
    return {
      key: { remoteJid: key.remoteJid || toJid(chatId), fromMe: true, id: key.id },
      pushName: '',
      status: 'PENDING',
      message,
      messageType,
      messageTimestamp: Number(timestamp) > 1e12 ? Math.floor(Number(timestamp) / 1000) : Number(timestamp) || Math.floor(Date.now() / 1000),
      instanceId: this.name,
      source: 'flx-openwa',
    };
  }

  /* ---------- OpenWA events → Evolution webhooks ---------- */

  emit<E extends WebhookEvent>(event: E, data: WebhookEventMap[E]): void {
    const conf = this.conf;
    if (!conf) return;
    this.d.hooks.emit(this.name, conf.webhook, conf.token || '', event, data, this.me?.jid || '');
  }

  async onEvent(event: string, data: Record<string, unknown>): Promise<void> {
    switch (event) {
      case 'message.received':
      case 'message.sent':
        return this.onMessage(data as unknown as OwaMessage);
      case 'message.ack':
      case 'message.failed': {
        const full = String(data.messageId || data.id || '');
        this.remember(full);
        const key = parseMessageId(full);
        this.emit('messages.update', {
          keyId: key.id,
          remoteJid: key.remoteJid || toJid(String(data.chatId || '')),
          fromMe: key.remoteJid ? key.fromMe : true,
          participant: key.participant,
          status: evoStatus(data.status, data.ack),
          instanceId: this.name,
        });
        return;
      }
      case 'message.revoked': {
        const key = parseMessageId(String(data.revokedId || data.id || ''));
        this.emit('messages.delete', { id: key.id, remoteJid: key.remoteJid || toJid(String(data.chatId || '')), fromMe: key.fromMe });
        return;
      }
      case 'message.reaction': {
        const target = parseMessageId(String(data.messageId || ''));
        const sender = String(data.senderId || '');
        const chat = toJid(String(data.chatId || ''));
        const mine = !!this.me?.jid && toJid(sender).split('@')[0] === this.me.jid.split('@')[0];
        this.emit('messages.upsert', {
          key: { remoteJid: chat, fromMe: mine, id: `R${target.id}${Date.now().toString(36)}`, participant: chat.endsWith('@g.us') ? toJid(sender) : undefined },
          pushName: '',
          status: 'DELIVERY_ACK',
          message: { reactionMessage: { key: { remoteJid: target.remoteJid || chat, fromMe: target.remoteJid ? target.fromMe : !mine, id: target.id }, text: String(data.reaction || '') } },
          messageType: 'reactionMessage',
          messageTimestamp: Math.floor(Date.now() / 1000),
          instanceId: this.name,
          source: 'flx-openwa',
        });
        return;
      }
      case 'message.edited': {
        const m = data as unknown as OwaMessage & { messageId: string };
        const key = keyOf({ ...m, id: String(m.messageId || m.id) });
        this.emit('messages.upsert', {
          key: { ...key, id: `E${key.id}${Date.now().toString(36)}` },
          pushName: '',
          status: 'DELIVERY_ACK',
          message: { protocolMessage: { type: 'MESSAGE_EDIT', key, editedMessage: { conversation: String(m.body || '') } } },
          messageType: 'protocolMessage',
          messageTimestamp: Number(m.timestamp) || Math.floor(Date.now() / 1000),
          instanceId: this.name,
          source: 'flx-openwa',
        });
        return;
      }
      case 'session.qr':
        this.qr = String(data.qr || '');
        this.setState('connecting');
        if (this.qr) this.emit('qrcode.updated', { qrcode: { instance: this.name, pairingCode: this.pairingCode || null, code: '', base64: this.qr } });
        return;
      case 'session.authenticated':
        this.apply({ status: 'ready', phone: String(data.phone || ''), pushName: String(data.pushName || '') });
        this.connectedAt = Date.now();
        return;
      case 'session.disconnected':
        this.lastError = String(data.reason || '');
        this.setState('close');
        return;
      case 'session.status':
        this.setState(mapState(String(data.status || '')));
        if (this.state === 'open' && !this.me?.jid) void this.refresh();
        return;
      case 'presence.update': {
        const chat = toJid(String(data.chatId || ''));
        const presences: Record<string, { lastKnownPresence: string; lastSeen?: number }> = {};
        for (const p of (Array.isArray(data.participants) ? data.participants : []) as Array<{ id?: string; state?: string; lastSeen?: number }>) {
          if (p?.id) presences[toJid(p.id)] = { lastKnownPresence: String(p.state || ''), lastSeen: p.lastSeen };
        }
        this.emit('presence.update', { id: chat, presences });
        return;
      }
    }
  }

  private async onMessage(m: OwaMessage): Promise<void> {
    if (!m?.id || m.chatId === 'status@broadcast' || m.to === 'status@broadcast' || m.from === 'status@broadcast') return;
    this.remember(String(m.id));
    if (m.type === 'revoked') {
      const key = keyOf(m);
      this.emit('messages.delete', { id: key.id, remoteJid: key.remoteJid, fromMe: key.fromMe });
      return;
    }
    let b64 = '';
    const hook = this.conf?.webhook;
    if (hook?.enabled && hook.base64 && MEDIA_TYPES.has(String(m.type))) {
      if (m.media?.data) b64 = m.media.data.replace(/^data:[^,]*,/, '');
      else if (!m.media?.sizeBytes || m.media.sizeBytes <= MAX_WEBHOOK_MEDIA) {
        const id = this.conf.sessionId;
        const buf = id ? await this.owa.media(id, m.chatId, String(m.id)).catch(() => null) : null;
        if (buf) b64 = buf.toString('base64');
      }
    }
    const rec = toRecord(m, this.name, b64);
    const ours = this.sentIds.delete(rec.key.id);
    this.emit(ours ? 'send.message' : 'messages.upsert', rec);
  }

  row(): InstanceRow {
    const c = this.conf || { token: '', createdAt: 0 };
    const own = this.me?.jid || null;
    return {
      id: this.name,
      name: this.name,
      connectionStatus: this.state,
      ownerJid: own,
      number: own ? own.split('@')[0] : null,
      profileName: this.me?.name || null,
      profilePicUrl: null,
      integration: 'WHATSAPP-OPENWA',
      token: c.token || null,
      createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : null,
      updatedAt: this.connectedAt ? new Date(this.connectedAt).toISOString() : null,
      disconnectionReasonCode: null,
      disconnectionObject: this.state === 'close' && this.lastError ? this.lastError : null,
      engine: this.d.engine() || null,
    };
  }
}
