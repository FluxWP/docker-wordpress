import type { ConnectionState, EvoMessage, EvoMessageRecord, InstanceRow, WebhookEvent, WebhookEventMap } from './contract.ts';
import { HttpError } from './contract.ts';
import { autoReadKeys, type InstanceConfig, type Settings, type Store } from './config.ts';
import type { Backend } from './backend.ts';
import type { WebhookQueue } from './webhook.ts';

/*
 * One Evolution instance = one backend session (OpenWA session, GOWA device). The backend keeps the
 * WhatsApp login and the message store; this side keeps the instance token, the WordPress webhook, the
 * connection state FluxWP polls and a short id → backend id map for calls that only carry key.id.
 */

export interface SessionDeps {
  settings: Settings;
  store: Store;
  hooks: WebhookQueue;
  backend: Backend;
}

export interface StateUpdate {
  state?: ConnectionState;
  /** Phone or jid of the logged in account. */
  phone?: string;
  name?: string;
  error?: string;
  connectedAt?: number;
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
  readonly d: SessionDeps;

  constructor(name: string, deps: SessionDeps) {
    this.name = name;
    this.d = deps;
  }

  get conf(): InstanceConfig {
    return this.d.store.instances[this.name];
  }

  get backend(): Backend {
    return this.d.backend;
  }

  save(): void {
    this.d.store.save();
  }

  /* ---------- lifecycle (backend) ---------- */

  sid(): Promise<string> {
    return this.backend.sid(this);
  }

  ensureHook(): Promise<void> {
    return this.backend.ensureHook(this);
  }

  refresh(): Promise<void> {
    return this.backend.refresh(this);
  }

  async connect(number = ''): Promise<void> {
    const digits = String(number || '').replace(/\D/g, '');
    if (digits !== this.pairNumber) this.pairingCode = '';
    this.pairNumber = digits;
    await this.backend.connect(this, digits);
  }

  restart(): Promise<void> {
    return this.backend.restart(this);
  }

  async logout(): Promise<void> {
    await this.backend.logout(this);
    this.loggedOut();
  }

  /** The account was unlinked (from WordPress, the phone or the server): Evolution sends close/401 and logout.instance. */
  loggedOut(reason = 401): void {
    this.me = null;
    this.setState('close', reason);
    this.emit('logout.instance', { instance: this.name, statusReason: reason });
  }

  destroy(): Promise<void> {
    return this.backend.destroy(this);
  }

  /** Backend session id of a connected number, or 400. */
  async need(): Promise<string> {
    const id = await this.sid();
    if (this.state !== 'open') {
      await this.refresh();
      if ((this.state as ConnectionState) !== 'open') throw new HttpError(400, `The "${this.name}" instance is not connected`);
    }
    return id;
  }

  /** Backend state → local state (and connection.update when it changes). */
  update(u: StateUpdate): void {
    if (u.phone || u.name) {
      const raw = String(u.phone || '');
      const digits = raw.split('@')[0].split(':')[0].replace(/\D/g, '');
      this.me = { jid: digits ? `${digits}@s.whatsapp.net` : this.me?.jid || '', name: String(u.name || this.me?.name || '') };
    }
    if (u.error) this.lastError = u.error;
    if (u.connectedAt) this.connectedAt = u.connectedAt;
    if (u.state) this.setState(u.state);
  }

  /** reason: Evolution's statusReason on close (401 logged out, 403 banned, 428 connection lost). */
  setState(next: ConnectionState, reason?: number): void {
    if (next === 'open') {
      this.qr = '';
      this.pairingCode = '';
      if (!this.connectedAt) this.connectedAt = Date.now();
    }
    if (next === this.state) return;
    this.state = next;
    this.emit('connection.update', {
      instance: this.name,
      state: next,
      statusReason: next === 'close' ? (reason ?? 428) : next === 'open' ? 200 : undefined,
      wuid: this.me?.jid || undefined,
      profileName: this.me?.name || undefined,
    });
  }

  /* ---------- ids ---------- */

  /** Remembers the backend id behind an Evolution key.id. */
  remember(short: string, full: string): void {
    if (!short || !full || short === full) return;
    this.ids.set(short, full);
    if (this.ids.size > 5000) this.ids.delete(this.ids.keys().next().value as string);
  }

  lookup(short: string): string | undefined {
    return this.ids.get(short);
  }

  /** Marks an id the bridge sent, so the backend's echo of it becomes send.message. */
  markSent(shortId: string): void {
    this.sentIds.add(shortId);
    if (this.sentIds.size > 2000) this.sentIds.delete(this.sentIds.values().next().value as string);
  }

  /** true once for an id the bridge sent itself. */
  takeSent(shortId: string): boolean {
    return this.sentIds.delete(shortId);
  }

  /** Evolution record of a message the bridge just sent (the send route's answer). */
  sentRecord(key: { remoteJid: string; id: string }, message: EvoMessage, messageType: string, timestamp?: number): EvoMessageRecord {
    const t = Number(timestamp) || 0;
    return {
      key: { remoteJid: key.remoteJid, fromMe: true, id: key.id },
      pushName: this.me?.name || '',
      status: 'PENDING',
      message,
      messageType,
      messageTimestamp: t > 1e12 ? Math.floor(t / 1000) : t || Math.floor(Date.now() / 1000),
      instanceId: this.name,
      source: this.backend.source,
    };
  }

  /* ---------- Evolution webhooks to WordPress ---------- */

  emit<E extends WebhookEvent>(event: E, data: WebhookEventMap[E]): void {
    const conf = this.conf;
    if (!conf) return;
    // groupsIgnore: group chats do not reach WordPress.
    if (conf.settings?.groupsIgnore && JSON.stringify(data).includes('@g.us"') && /^(messages|send\.message|chats|presence)/.test(event)) return;
    this.d.hooks.emit(this.name, conf.webhook, conf.token || '', event, data, this.me?.jid || '');
    // readMessages / readStatus: mark incoming messages read on the backend (best effort).
    const keys = autoReadKeys(conf.settings, event, data);
    if (keys.length && this.state === 'open') {
      this.need().then((id) => this.backend.read(this, id, keys as never)).catch(() => null);
    }
  }

  /** One backend webhook event → Evolution webhooks. */
  onEvent(event: string, data: Record<string, unknown>): Promise<void> {
    return this.backend.onEvent(this, event, data);
  }

  /** Media for a webhook (webhookBase64 on and the file not too large), "" otherwise. */
  wantsBase64(): boolean {
    const hook = this.conf?.webhook;
    return !!(hook?.enabled && hook.base64);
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
      integration: this.backend.integration,
      token: c.token || null,
      createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : null,
      updatedAt: this.connectedAt ? new Date(this.connectedAt).toISOString() : null,
      disconnectionReasonCode: null,
      disconnectionObject: this.state === 'close' && this.lastError ? this.lastError : null,
      engine: this.backend.engine() || null,
    };
  }
}
