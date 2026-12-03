import type { IncomingHttpHeaders } from 'node:http';
import { createHmac } from 'node:crypto';
import type { ConnectionState, EvoMessageRecord, GroupRow, MessageKey, SendStatusBody } from '../contract.ts';
import { HttpError } from '../contract.ts';
import { safeEqual, type Settings } from '../config.ts';
import { extOf, jidUser, mimeOf, sameUser, toEvoJid, unixSeconds } from '../convert.ts';
import { oggSeconds, sniffAudio } from '../audio.ts';
import type { Backend, ChatRow, InboundEvent, MediaIn, MediaOut, QuotedKey, SentRef } from '../backend.ts';
import type { Session } from '../session.ts';
import { Gowa, type GowaDevice, type GowaFile, type GowaGroup, type GowaWebhookBody } from './client.ts';
import { fileNameOf, historyRecord, keyOf, mediaOf, receiptStatus, toRecord, type GowaMessagePayload } from './convert.ts';

/*
 * GOWA (go-whatsapp-web-multidevice, MIT, whatsmeow) behind the bridge. One Evolution instance = one GOWA
 * device whose id is the instance name. The device webhook points at the bridge and is signed with
 * X-Hub-Signature-256. GOWA does not report messages sent through its API, so send.message comes from the
 * bridge; it has no login webhook either, so after a QR the bridge polls the device until it is logged in.
 */

export function mapDeviceState(st: GowaDevice['state'] | string, waitingForQr: boolean): ConnectionState {
  if (st === 'logged_in') return 'open';
  if (st === 'connecting') return 'connecting';
  if (st === 'connected') return waitingForQr ? 'connecting' : 'close';
  return 'close';
}

/** GOWA answers an unknown device with 404 or with 500 "device … not found". */
function missing(e: unknown): boolean {
  const x = e as HttpError;
  return x?.status === 404 || /device .*not found/i.test(String(x?.message || ''));
}

const MAX_WEBHOOK_MEDIA = 16 * 1024 * 1024;
/** How long the bridge watches a device for the QR scan. */
const LOGIN_WATCH_MS = 3 * 60 * 1000;

export class GowaBackend implements Backend {
  readonly kind = 'gowa' as const;
  readonly integration = 'WHATSAPP-GOWA' as const;
  readonly source = 'flx-gowa' as const;
  readonly hookPath = '/gowa/events';
  readonly echoesSends = false;
  readonly api: Gowa;
  private settings: Settings;
  private version = '';
  private watching = new Set<string>();
  /** Poll interval of the login watch (tests shorten it). */
  pollMs = 3000;

  constructor(settings: Settings, api?: Gowa) {
    this.settings = settings;
    this.api = api || new Gowa(settings.upstreamUrl, settings.upstreamKey);
  }

  engine(): string {
    return this.version ? `whatsmeow (GOWA ${this.version})` : 'whatsmeow';
  }

  async boot(): Promise<void> {
    for (let n = 0; n < 60; n++) {
      try {
        this.version = String((await this.api.info()).version || '');
        return;
      } catch {
        await new Promise((ok) => setTimeout(ok, 2000));
      }
    }
  }

  private hook() {
    return { url: `${this.settings.selfUrl.replace(/\/$/, '')}${this.hookPath}`, secret: this.settings.hookSecret };
  }

  /* ---------- lifecycle ---------- */

  async sid(s: Session): Promise<string> {
    const c = s.conf;
    if (c.sessionId) return c.sessionId;
    const existing = await this.api.device(s.name).catch((e: HttpError) => (missing(e) ? null : Promise.reject(e)));
    const row = existing || (await this.api.createDevice(s.name, this.hook()));
    c.sessionId = row.id || s.name;
    s.save();
    if (existing) await this.ensureHook(s).catch((e: Error) => console.warn(`[${s.name}] GOWA webhook: ${e.message}`));
    this.apply(s, row);
    return c.sessionId;
  }

  async ensureHook(s: Session): Promise<void> {
    const id = await this.sid(s);
    await this.api.setHook(id, this.hook());
  }

  apply(s: Session, row: Partial<GowaDevice>): void {
    s.update({
      phone: row.jid || row.phone_number || undefined,
      name: row.display_name || undefined,
      state: row.state ? mapDeviceState(row.state, !!(s.qr || s.pairingCode)) : undefined,
    });
  }

  async refresh(s: Session): Promise<void> {
    const id = s.conf?.sessionId;
    if (!id) return;
    try {
      this.apply(s, await this.api.device(id));
    } catch (e) {
      if (missing(e)) {
        delete s.conf.sessionId;
        s.save();
        s.setState('close');
      }
    }
  }

  async connect(s: Session, digits: string): Promise<void> {
    const id = await this.sid(s);
    await this.refresh(s);
    if (s.state === 'open') return;
    try {
      if (digits) {
        if (!s.pairingCode) s.pairingCode = (await this.api.loginCode(id, digits)).pair_code || '';
      } else {
        const r = await this.api.login(id);
        if (r.qr_link) {
          const png = await this.api.file(r.qr_link, 2 * 1024 * 1024);
          s.qr = `data:image/png;base64,${png.toString('base64')}`;
        }
      }
    } catch (e) {
      // "already logged in": the device paired meanwhile.
      if (/already logged/i.test((e as Error).message)) return this.refresh(s);
      throw e;
    }
    s.setState('connecting');
    if (s.qr) s.emit('qrcode.updated', { qrcode: { instance: s.name, pairingCode: s.pairingCode || null, code: '', base64: s.qr } });
    this.watch(s, id);
  }

  /** Polls the device after a QR / pairing code until it logs in (GOWA sends no login webhook). */
  private watch(s: Session, id: string): void {
    if (this.watching.has(s.name)) return;
    this.watching.add(s.name);
    const until = Date.now() + LOGIN_WATCH_MS;
    const tick = async (): Promise<void> => {
      try {
        const row = await this.api.device(id).catch(() => null);
        if (row) this.apply(s, row);
      } finally {
        if (s.state === 'open' || Date.now() > until || !s.conf) this.watching.delete(s.name);
        else setTimeout(() => void tick(), this.pollMs).unref();
      }
    };
    setTimeout(() => void tick(), this.pollMs).unref();
  }

  async restart(s: Session): Promise<void> {
    const id = await this.sid(s);
    await this.api.reconnect(id);
    await this.refresh(s);
  }

  async logout(s: Session): Promise<void> {
    const id = s.conf?.sessionId;
    if (id) await this.api.logout(id);
  }

  async destroy(s: Session): Promise<void> {
    const id = s.conf?.sessionId || s.name;
    await this.api.removeDevice(id).catch((e: HttpError) => (missing(e) ? null : Promise.reject(e)));
  }

  keyId(full: string): string {
    return full;
  }

  /* ---------- webhooks ---------- */

  verify(headers: IncomingHttpHeaders, raw: Buffer): boolean {
    const sig = String(headers['x-hub-signature-256'] || '');
    const want = 'sha256=' + createHmac('sha256', this.settings.hookSecret).update(raw).digest('hex');
    return safeEqual(sig, want);
  }

  parse(body: Record<string, unknown>): InboundEvent | null {
    const b = body as unknown as GowaWebhookBody;
    if (!b.event) return null;
    return { sessionId: String(b.session_id || ''), jid: String(b.device_id || ''), event: String(b.event), data: (b.payload || {}) as Record<string, unknown> };
  }

  async onEvent(s: Session, event: string, data: Record<string, unknown>): Promise<void> {
    if (s.state !== 'open' && event.startsWith('message')) {
      // Messages only flow on a logged in device: the scan happened, the watch may not have seen it yet.
      void this.refresh(s);
    }
    switch (event) {
      case 'message':
        return this.onMessage(s, data as unknown as GowaMessagePayload);
      case 'message.reaction': {
        const chat = toEvoJid(String(data.chat_id || ''));
        const mine = !!data.is_from_me;
        const target = String(data.reacted_message_id || '');
        if (!target) return;
        s.emit('messages.upsert', {
          key: { remoteJid: chat, fromMe: mine, id: String(data.id || `R${target}${Date.now().toString(36)}`), participant: chat.endsWith('@g.us') && !mine ? toEvoJid(String(data.from || '')) : undefined },
          pushName: mine ? '' : String(data.from_name || data.sender_display_name || ''),
          status: 'DELIVERY_ACK',
          // The reacted message's author is not in the payload: in a 1:1 chat a reaction from the contact is on our message.
          message: { reactionMessage: { key: { remoteJid: chat, fromMe: !mine, id: target }, text: String(data.reaction || '') } },
          messageType: 'reactionMessage',
          messageTimestamp: unixSeconds(data.timestamp),
          instanceId: s.name,
          source: this.source,
        });
        return;
      }
      case 'message.revoked': {
        const id = String(data.revoked_message_id || '');
        if (!id) return;
        s.emit('messages.delete', { id, remoteJid: toEvoJid(String(data.revoked_chat || data.chat_id || '')), fromMe: !!data.revoked_from_me });
        return;
      }
      case 'message.edited': {
        const original = String(data.original_message_id || '');
        if (!original) return;
        const p = data as unknown as GowaMessagePayload;
        const key = { ...keyOf(p), id: original };
        s.emit('messages.upsert', {
          key: { ...key, id: String(p.id || `E${original}${Date.now().toString(36)}`) },
          pushName: key.fromMe ? '' : String(p.from_name || ''),
          status: 'DELIVERY_ACK',
          message: { protocolMessage: { type: 'MESSAGE_EDIT', key, editedMessage: { conversation: String(p.body || '') } } },
          messageType: 'protocolMessage',
          messageTimestamp: unixSeconds(p.timestamp),
          instanceId: s.name,
          source: this.source,
        });
        return;
      }
      case 'message.ack': {
        const ids = (Array.isArray(data.ids) ? data.ids : []).map(String);
        const chat = toEvoJid(String(data.chat_id || ''));
        // A receipt from our own account is a chat we read on another device: the ids are incoming messages.
        const self = sameUser(String(data.from || ''), s.me?.jid || '') || /-self$/.test(String(data.receipt_type || ''));
        for (const keyId of ids) {
          s.emit('messages.update', {
            keyId,
            remoteJid: chat,
            fromMe: !self,
            participant: chat.endsWith('@g.us') && !self ? toEvoJid(String(data.from || '')) : undefined,
            status: receiptStatus(data.receipt_type),
            instanceId: s.name,
          });
        }
        return;
      }
      case 'chat_presence': {
        const from = toEvoJid(String(data.from || ''));
        const st = String(data.state || '');
        const presence = st === 'composing' ? (String(data.media || '') === 'audio' ? 'recording' : 'composing') : 'paused';
        s.emit('presence.update', { id: toEvoJid(String(data.chat_id || from)), presences: { [from]: { lastKnownPresence: presence } } });
        return;
      }
      case 'presence': {
        const from = toEvoJid(String(data.from || ''));
        const seen = data.last_seen ? unixSeconds(data.last_seen) : undefined;
        s.emit('presence.update', { id: from, presences: { [from]: { lastKnownPresence: String(data.state || ''), lastSeen: seen } } });
        return;
      }
      case 'device.logged_out':
        s.lastError = `${event}: ${String(data.reason || data.code || '')}`.trim();
        s.loggedOut(401);
        return;
      case 'device.temporary_ban':
        s.lastError = `${event}: ${String(data.reason || data.code || '')}`.trim();
        s.setState('close', 403);
        return;
      case 'device.reachout_timelock':
        s.lastError = `${event}: ${String(data.reason || '')}`.trim();
        return;
    }
  }

  private async onMessage(s: Session, p: GowaMessagePayload): Promise<void> {
    if (!p?.id || !p.chat_id || p.chat_id === 'status@broadcast' || p.chat_id.endsWith('@newsletter') || p.chat_id.endsWith('@broadcast')) return;
    let b64 = '';
    let seconds = 0;
    const media = mediaOf(p);
    // Voice notes are always read: GOWA does not report their length and the assistant limits it.
    if (media?.path && (s.wantsBase64() || media.field === 'audio')) {
      const buf = await this.api.file(media.path, Math.min(MAX_WEBHOOK_MEDIA, this.settings.maxMediaMb * 1024 * 1024)).catch(() => null);
      if (buf) {
        if (s.wantsBase64()) b64 = buf.toString('base64');
        if (media.field === 'audio') seconds = oggSeconds(buf);
      }
    }
    const rec = toRecord(p, s.name, b64);
    if (seconds && rec.message.audioMessage) rec.message.audioMessage.seconds = seconds;
    s.emit('messages.upsert', rec);
  }

  /* ---------- messages ---------- */

  /** Evolution media → what /send/* takes. GOWA fetches public URLs itself; documents are fetched here to keep their name. */
  private async file(m: MediaIn, fileName?: string, needBytes = false, audio = false): Promise<GowaFile> {
    if (m.base64) {
      const data = Buffer.from(m.base64, 'base64');
      return audio ? this.audioFile(data) : { data, mimetype: m.mimetype, fileName: fileName || `file.${extOf(m.mimetype || '')}` };
    }
    if (!m.url) throw new HttpError(400, 'media required');
    if (!needBytes && !audio) return { url: m.url, mimetype: m.mimetype, fileName };
    let r: Response;
    try {
      r = await fetch(m.url, { signal: AbortSignal.timeout(120000), redirect: 'follow' });
    } catch (e) {
      throw new HttpError(400, `media could not be downloaded: ${(e as Error).message}`);
    }
    if (!r.ok) throw new HttpError(400, `media could not be downloaded: HTTP ${r.status}`);
    const max = this.settings.maxMediaMb * 1024 * 1024;
    if (Number(r.headers.get('content-length') || 0) > max) throw new HttpError(413, 'Media too large');
    const data = Buffer.from(await r.arrayBuffer());
    if (data.length > max) throw new HttpError(413, 'Media too large');
    if (audio) return this.audioFile(data);
    const fromUrl = decodeURIComponent(new URL(m.url).pathname.split('/').pop() || '');
    const mimetype = m.mimetype || String(r.headers.get('content-type') || '').split(';')[0] || mimeOf(fromUrl) || undefined;
    return { data, mimetype, fileName: fileName || fromUrl || `file.${extOf(mimetype || '')}` };
  }

  /** GOWA checks the audio type against a list, so send the real type of the bytes (never octet-stream or "; codecs=opus"). */
  private audioFile(data: Buffer): GowaFile {
    const k = sniffAudio(data);
    if (!k) throw new HttpError(415, 'Unsupported audio format: send ogg (opus), mp3, m4a, aac, wav, amr or flac');
    return { data, mimetype: k.mime, fileName: `audio.${k.ext}` };
  }

  async sendText(_s: Session, id: string, o: { chat: string; text: string; mentions: string[]; linkPreview: boolean; quoted?: QuotedKey }): Promise<SentRef> {
    const r = await this.api.sendText(id, {
      phone: o.chat,
      message: o.text,
      reply_message_id: o.quoted?.id || undefined,
      mentions: o.mentions.length ? o.mentions.map(jidUser) : undefined,
    });
    return { id: r.message_id };
  }

  async sendMedia(
    _s: Session,
    id: string,
    o: { chat: string; type: 'image' | 'video' | 'audio' | 'document'; media: MediaIn; caption?: string; fileName?: string; ptt?: boolean; quoted?: QuotedKey },
  ): Promise<SentRef> {
    const kind = o.type === 'document' ? 'file' : o.type;
    const file = await this.file(o.media, o.fileName, o.type === 'document', o.type === 'audio');
    const r = await this.api.sendFile(id, kind, { phone: o.chat, file, caption: o.caption, ptt: o.ptt, reply_message_id: o.quoted?.id || undefined });
    return { id: r.message_id };
  }

  async sendStatus(_s: Session, id: string, b: SendStatusBody, media?: MediaIn): Promise<string> {
    const phone = 'status@broadcast';
    if (b.type === 'text') return (await this.api.sendText(id, { phone, message: String(b.content || '') })).message_id;
    if (!media) throw new HttpError(400, 'content required');
    const kind = b.type === 'image' ? 'image' : b.type === 'video' ? 'video' : 'audio';
    return (await this.api.sendFile(id, kind, { phone, file: await this.file(media, undefined, false, kind === 'audio'), caption: b.caption })).message_id;
  }

  async react(_s: Session, id: string, key: MessageKey, emoji: string): Promise<void> {
    await this.api.react(id, key.id, { phone: key.remoteJid, emoji });
  }

  async edit(_s: Session, id: string, key: MessageKey, text: string): Promise<void> {
    await this.api.update(id, key.id, { phone: key.remoteJid, message: text });
  }

  async revoke(_s: Session, id: string, key: MessageKey): Promise<void> {
    await this.api.revoke(id, key.id, { phone: key.remoteJid });
  }

  async read(_s: Session, id: string, keys: MessageKey[]): Promise<void> {
    for (const k of keys) await this.api.read(id, k.id, { phone: k.remoteJid }).catch(() => null);
  }

  /* ---------- chats, contacts, groups ---------- */

  async typing(_s: Session, id: string, chat: string, state: 'typing' | 'recording' | 'paused'): Promise<void> {
    // GOWA has one "composing" state; recording shows as typing.
    await this.api.chatPresence(id, { phone: chat, action: state === 'paused' ? 'stop' : 'start' });
  }

  async check(_s: Session, id: string, number: string): Promise<{ exists: boolean; jid: string }> {
    const digits = jidUser(number).replace(/\D/g, '');
    const r = await this.api.check(id, digits);
    return { exists: !!r.is_on_whatsapp, jid: `${digits}@s.whatsapp.net` };
  }

  async disappearing(_s: Session, id: string, chat: string, seconds: number): Promise<void> {
    await this.api.disappearing(id, chat, seconds);
  }

  async picture(_s: Session, id: string, jid: string): Promise<string | null> {
    return (await this.api.avatar(id, jid)).url || null;
  }

  async media(_s: Session, id: string, key: MessageKey): Promise<MediaOut> {
    if (!key.remoteJid) throw new HttpError(400, 'message.key.remoteJid required');
    const d = await this.api.download(id, key.id, key.remoteJid);
    const path = d.file_path || d.file_url || '';
    if (!path) throw new HttpError(404, 'Media not found');
    const data = await this.api.file(path, this.settings.maxMediaMb * 1024 * 1024);
    return { data, mimetype: mimeOf(path) || undefined, fileName: d.filename || fileNameOf(path) || undefined };
  }

  async chats(_s: Session, id: string, limit: number): Promise<ChatRow[]> {
    const r = await this.api.chats(id, limit);
    return (r.data || [])
      .map((c) => ({ jid: toEvoJid(c.jid), name: c.name || null, timestamp: c.last_message_time ? unixSeconds(c.last_message_time) : 0, unread: 0 }))
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  async history(s: Session, id: string, chat: string, limit: number): Promise<EvoMessageRecord[]> {
    const r = await this.api.messages(id, chat, limit);
    return (r.data || []).map((m) => historyRecord(m, s.name));
  }

  private groupRow(g: GowaGroup, withP: boolean): GroupRow {
    const parts = g.Participants || [];
    return {
      id: g.JID,
      subject: g.Name || '',
      subjectOwner: g.OwnerPN ? toEvoJid(g.OwnerPN) : g.OwnerJID ? toEvoJid(g.OwnerJID) : null,
      size: Number(g.ParticipantCount) || parts.length,
      creation: g.GroupCreated ? unixSeconds(g.GroupCreated) : null,
      desc: g.Topic || null,
      announce: !!g.IsAnnounce,
      restrict: !!g.IsLocked,
      ...(withP
        ? {
            participants: parts.map((p) => ({
              id: toEvoJid(p.PhoneNumber && !p.JID.endsWith('@s.whatsapp.net') ? p.PhoneNumber : p.JID),
              admin: p.IsSuperAdmin ? ('superadmin' as const) : p.IsAdmin ? ('admin' as const) : null,
            })),
          }
        : {}),
    };
  }

  async groups(_s: Session, id: string, withParticipants: boolean): Promise<GroupRow[]> {
    const r = await this.api.myGroups(id);
    return (r.data || []).map((g) => this.groupRow(g, withParticipants));
  }

  async group(_s: Session, id: string, jid: string): Promise<GroupRow> {
    return this.groupRow(await this.api.groupInfo(id, jid), true);
  }
}
