import type { IncomingHttpHeaders } from 'node:http';
import { createHmac } from 'node:crypto';
import type { ConnectionState, EvoMessageRecord, GroupRow, MessageKey, SendStatusBody } from '../contract.ts';
import { HttpError } from '../contract.ts';
import { safeEqual, type Settings } from '../config.ts';
import type { Backend, ChatRow, InboundEvent, MediaIn, MediaOut, QuotedKey, SentRef } from '../backend.ts';
import type { Session } from '../session.ts';
import { OpenWa, type OwaGroupInfo, type OwaMediaInput, type OwaMessage, type OwaSession, type OwaWebhookBody, type SessionStatus } from './client.ts';
import { oggSeconds } from '../audio.ts';
import { MEDIA_TYPES, evoStatus, keyOf, parseMessageId, serializeKey, toChatId, toJid, toRecord } from './convert.ts';

/*
 * OpenWA (https://github.com/rmyndharis/OpenWA, MIT) behind the bridge. One Evolution instance = one OpenWA
 * session with the same name. OpenWA ids carry the chat ("true_9053…@c.us_3EB0…"); Evolution keys only the
 * short id, so the bridge remembers short → full for messages it has seen and rebuilds the rest.
 * OpenWA webhooks: { event, sessionId, data } signed with X-OpenWA-Signature: sha256=<hmac>.
 */

export function mapState(s: SessionStatus | string): ConnectionState {
  if (s === 'ready') return 'open';
  if (s === 'initializing' || s === 'qr_ready' || s === 'authenticating') return 'connecting';
  return 'close';
}

const MAX_WEBHOOK_MEDIA = 16 * 1024 * 1024;

export class OpenWaBackend implements Backend {
  readonly kind = 'openwa' as const;
  readonly integration = 'WHATSAPP-OPENWA' as const;
  readonly source = 'flx-openwa' as const;
  readonly hookPath = '/openwa/events';
  readonly echoesSends = true;
  readonly owa: OpenWa;
  private settings: Settings;
  private engineType = '';

  constructor(settings: Settings, owa?: OpenWa) {
    this.settings = settings;
    this.owa = owa || new OpenWa(settings.upstreamUrl, settings.upstreamKey);
  }

  engine(): string {
    return this.engineType;
  }

  async boot(): Promise<void> {
    for (let n = 0; n < 60; n++) {
      try {
        this.engineType = (await this.owa.engine()).engineType || '';
        return;
      } catch {
        await new Promise((ok) => setTimeout(ok, 2000));
      }
    }
  }

  /* ---------- lifecycle ---------- */

  async sid(s: Session): Promise<string> {
    const c = s.conf;
    if (c.sessionId) return c.sessionId;
    const row = (await this.owa.findSession(s.name)) || (await this.owa.createSession(s.name));
    c.sessionId = row.id;
    s.save();
    await this.ensureHook(s).catch((e: Error) => console.warn(`[${s.name}] OpenWA webhook: ${e.message}`));
    this.apply(s, row);
    return row.id;
  }

  async ensureHook(s: Session): Promise<void> {
    const id = await this.sid(s);
    const url = `${this.settings.selfUrl.replace(/\/$/, '')}${this.hookPath}`;
    const list = await this.owa.hooks(id).catch(() => []);
    const mine = list.find((h) => h.id === s.conf.hookId) || list.find((h) => h.url === url);
    const hook = mine ? await this.owa.updateHook(id, mine.id, url, this.settings.hookSecret) : await this.owa.addHook(id, url, this.settings.hookSecret);
    s.conf.hookId = hook.id;
    s.save();
  }

  apply(s: Session, row: Pick<OwaSession, 'status' | 'phone' | 'pushName' | 'lastError' | 'connectedAt'>): void {
    s.update({
      phone: row.phone || undefined,
      name: row.pushName || undefined,
      error: row.lastError || undefined,
      connectedAt: row.connectedAt ? Date.parse(row.connectedAt) || undefined : undefined,
      state: mapState(row.status),
    });
  }

  async refresh(s: Session): Promise<void> {
    const id = s.conf?.sessionId;
    if (!id) return;
    try {
      this.apply(s, await this.owa.getSession(id));
    } catch (e) {
      if ((e as HttpError).status === 404) {
        delete s.conf.sessionId;
        delete s.conf.hookId;
        s.save();
        s.setState('close');
      }
    }
  }

  async connect(s: Session, digits: string): Promise<void> {
    const id = await this.sid(s);
    const row = await this.owa.getSession(id);
    if (row.status === 'ready') return this.apply(s, row);
    if (!['initializing', 'qr_ready', 'authenticating'].includes(row.status)) this.apply(s, await this.owa.start(id));
    for (let n = 0; n < 100; n++) {
      const cur = await this.owa.getSession(id);
      this.apply(s, cur);
      if (cur.status === 'ready') return;
      if (cur.status === 'qr_ready' || cur.status === 'authenticating') {
        if (digits && !s.pairingCode) {
          const p = await this.owa.pairingCode(id, digits).catch((e: Error) => {
            s.lastError = e.message;
            return null;
          });
          if (p?.pairingCode) s.pairingCode = p.pairingCode;
        }
        const q = await this.owa.qr(id).catch(() => null);
        if (q?.qrCode) s.qr = q.qrCode;
        if (s.qr || s.pairingCode) return;
      }
      if (cur.status === 'failed' || cur.status === 'action_required') throw new HttpError(400, cur.lastError || `OpenWA session is ${cur.status}`);
      await new Promise((ok) => setTimeout(ok, 250));
    }
  }

  async restart(s: Session): Promise<void> {
    const id = await this.sid(s);
    await this.owa.stop(id).catch(() => null);
    this.apply(s, await this.owa.start(id));
  }

  async logout(s: Session): Promise<void> {
    const id = s.conf?.sessionId;
    if (id) this.apply(s, await this.owa.logout(id));
  }

  async destroy(s: Session): Promise<void> {
    const id = s.conf?.sessionId;
    if (id) await this.owa.remove(id).catch((e: HttpError) => (e.status === 404 ? null : Promise.reject(e)));
  }

  /* ---------- ids ---------- */

  keyId(full: string): string {
    return parseMessageId(full).id;
  }

  private see(s: Session, full: string): void {
    s.remember(parseMessageId(full).id, full);
  }

  /** OpenWA message id for an Evolution key. */
  private resolve(s: Session, key: Partial<MessageKey> & { id: string }): string {
    return s.lookup(key.id) || (this.engineType === 'baileys' ? key.id : serializeKey(key));
  }

  /* ---------- webhooks ---------- */

  verify(headers: IncomingHttpHeaders, raw: Buffer): boolean {
    const sig = String(headers['x-openwa-signature'] || '');
    const want = 'sha256=' + createHmac('sha256', this.settings.hookSecret).update(raw).digest('hex');
    return safeEqual(sig, want);
  }

  parse(body: Record<string, unknown>): InboundEvent | null {
    const b = body as unknown as OwaWebhookBody;
    if (!b.event || b.event === 'test') return null;
    return { sessionId: String(b.sessionId || ''), event: String(b.event), data: (b.data || {}) as Record<string, unknown> };
  }

  async onEvent(s: Session, event: string, data: Record<string, unknown>): Promise<void> {
    switch (event) {
      case 'message.received':
      case 'message.sent':
        return this.onMessage(s, data as unknown as OwaMessage);
      case 'message.ack':
      case 'message.failed': {
        const full = String(data.messageId || data.id || '');
        this.see(s, full);
        const key = parseMessageId(full);
        s.emit('messages.update', {
          keyId: key.id,
          remoteJid: key.remoteJid || toJid(String(data.chatId || '')),
          fromMe: key.remoteJid ? key.fromMe : true,
          participant: key.participant,
          status: evoStatus(data.status, data.ack),
          instanceId: s.name,
        });
        return;
      }
      case 'message.revoked': {
        const key = parseMessageId(String(data.revokedId || data.id || ''));
        s.emit('messages.delete', { id: key.id, remoteJid: key.remoteJid || toJid(String(data.chatId || '')), fromMe: key.fromMe });
        return;
      }
      case 'message.reaction': {
        const target = parseMessageId(String(data.messageId || ''));
        const sender = String(data.senderId || '');
        const chat = toJid(String(data.chatId || ''));
        const mine = !!s.me?.jid && toJid(sender).split('@')[0] === s.me.jid.split('@')[0];
        s.emit('messages.upsert', {
          key: { remoteJid: chat, fromMe: mine, id: `R${target.id}${Date.now().toString(36)}`, participant: chat.endsWith('@g.us') ? toJid(sender) : undefined },
          pushName: '',
          status: 'DELIVERY_ACK',
          message: { reactionMessage: { key: { remoteJid: target.remoteJid || chat, fromMe: target.remoteJid ? target.fromMe : !mine, id: target.id }, text: String(data.reaction || '') } },
          messageType: 'reactionMessage',
          messageTimestamp: Math.floor(Date.now() / 1000),
          instanceId: s.name,
          source: this.source,
        });
        return;
      }
      case 'message.edited': {
        const m = data as unknown as OwaMessage & { messageId: string };
        const key = keyOf({ ...m, id: String(m.messageId || m.id) });
        s.emit('messages.upsert', {
          key: { ...key, id: `E${key.id}${Date.now().toString(36)}` },
          pushName: '',
          status: 'DELIVERY_ACK',
          message: { protocolMessage: { type: 'MESSAGE_EDIT', key, editedMessage: { conversation: String(m.body || '') } } },
          messageType: 'protocolMessage',
          messageTimestamp: Number(m.timestamp) || Math.floor(Date.now() / 1000),
          instanceId: s.name,
          source: this.source,
        });
        return;
      }
      case 'session.qr':
        s.qr = String(data.qr || '');
        s.setState('connecting');
        if (s.qr) s.emit('qrcode.updated', { qrcode: { instance: s.name, pairingCode: s.pairingCode || null, code: '', base64: s.qr } });
        return;
      case 'session.authenticated':
        s.update({ phone: String(data.phone || ''), name: String(data.pushName || ''), connectedAt: Date.now(), state: 'open' });
        return;
      case 'session.disconnected': {
        s.lastError = String(data.reason || '');
        // Unlinked on the phone / replaced by another session: needs a new QR, not a restart.
        if (/logout|logged.?out|unpair|conflict|removed/i.test(s.lastError)) s.loggedOut(401);
        else s.setState('close', 428);
        return;
      }
      case 'session.status':
        s.setState(mapState(String(data.status || '')));
        if (s.state === 'open' && !s.me?.jid) void this.refresh(s);
        return;
      case 'presence.update': {
        const chat = toJid(String(data.chatId || ''));
        const presences: Record<string, { lastKnownPresence: string; lastSeen?: number }> = {};
        for (const p of (Array.isArray(data.participants) ? data.participants : []) as Array<{ id?: string; state?: string; lastSeen?: number }>) {
          if (p?.id) presences[toJid(p.id)] = { lastKnownPresence: String(p.state || ''), lastSeen: p.lastSeen };
        }
        s.emit('presence.update', { id: chat, presences });
        return;
      }
    }
  }

  private async onMessage(s: Session, m: OwaMessage): Promise<void> {
    if (!m?.id || m.chatId === 'status@broadcast' || m.to === 'status@broadcast' || m.from === 'status@broadcast') return;
    this.see(s, String(m.id));
    if (m.type === 'revoked') {
      const key = keyOf(m);
      s.emit('messages.delete', { id: key.id, remoteJid: key.remoteJid, fromMe: key.fromMe });
      return;
    }
    let b64 = '';
    let seconds = 0;
    const isAudio = m.type === 'audio' || m.type === 'voice';
    if ((s.wantsBase64() && MEDIA_TYPES.has(String(m.type))) || isAudio) {
      let buf: Buffer | null = null;
      if (m.media?.data) buf = Buffer.from(m.media.data.replace(/^data:[^,]*,/, ''), 'base64');
      else if (!m.media?.sizeBytes || m.media.sizeBytes <= MAX_WEBHOOK_MEDIA) {
        const id = s.conf.sessionId;
        buf = id ? await this.owa.media(id, m.chatId, String(m.id)).catch(() => null) : null;
      }
      if (buf) {
        if (s.wantsBase64()) b64 = buf.toString('base64');
        if (isAudio) seconds = oggSeconds(buf); // OpenWA does not report the length of a voice note
      }
    }
    const rec = toRecord(m, s.name, b64);
    if (seconds && rec.message.audioMessage) rec.message.audioMessage.seconds = seconds;
    s.emit(s.takeSent(rec.key.id) ? 'send.message' : 'messages.upsert', rec);
  }

  /* ---------- messages ---------- */

  private quoted(s: Session, q?: QuotedKey): string | undefined {
    return q?.id ? this.resolve(s, q) : undefined;
  }

  private media_(m: MediaIn): OwaMediaInput {
    return { url: m.url, base64: m.base64, mimetype: m.mimetype };
  }

  async sendText(s: Session, id: string, o: { chat: string; text: string; mentions: string[]; linkPreview: boolean; quoted?: QuotedKey }): Promise<SentRef> {
    const r = await this.owa.sendText(id, {
      chatId: toChatId(o.chat),
      text: o.text,
      mentions: o.mentions.length ? o.mentions.map(toChatId) : undefined,
      linkPreview: o.linkPreview,
      quotedMessageId: this.quoted(s, o.quoted),
    });
    return { id: r.messageId, timestamp: r.timestamp };
  }

  async sendMedia(
    s: Session,
    id: string,
    o: { chat: string; type: 'image' | 'video' | 'audio' | 'document'; media: MediaIn; caption?: string; fileName?: string; ptt?: boolean; quoted?: QuotedKey },
  ): Promise<SentRef> {
    const r = await this.owa.sendMedia(id, o.type, {
      chatId: toChatId(o.chat),
      ...this.media_(o.media),
      filename: o.fileName,
      caption: o.caption,
      ptt: o.ptt || undefined,
      quotedMessageId: this.quoted(s, o.quoted),
    });
    return { id: r.messageId, timestamp: r.timestamp };
  }

  async sendStatus(_s: Session, id: string, b: SendStatusBody, media?: MediaIn): Promise<string> {
    if (b.type === 'text') return (await this.owa.statusText(id, { text: String(b.content || ''), backgroundColor: b.backgroundColor, font: b.font })).statusId;
    if ((b.type === 'image' || b.type === 'video') && media) return (await this.owa.statusMedia(id, b.type, this.media_(media), b.caption)).statusId;
    throw new HttpError(400, 'OpenWA status supports text, image and video');
  }

  async react(s: Session, id: string, key: MessageKey, emoji: string): Promise<void> {
    await this.owa.react(id, { chatId: toChatId(key.remoteJid), messageId: this.resolve(s, key), emoji });
  }

  async edit(s: Session, id: string, key: MessageKey, text: string): Promise<void> {
    await this.owa.edit(id, { chatId: toChatId(key.remoteJid), messageId: this.resolve(s, key), body: text });
  }

  async revoke(s: Session, id: string, key: MessageKey): Promise<void> {
    const r = await this.owa.del(id, { chatId: toChatId(key.remoteJid), messageId: this.resolve(s, key), forEveryone: true });
    if (!r.success) throw new HttpError(400, 'Message was not deleted');
  }

  async read(s: Session, id: string, keys: MessageKey[]): Promise<void> {
    const byChat = new Map<string, string[]>();
    for (const k of keys) {
      const chat = toChatId(k.remoteJid);
      byChat.set(chat, [...(byChat.get(chat) || []), this.resolve(s, k)]);
    }
    for (const [chat, ids] of byChat) await this.owa.read(id, chat, ids).catch(() => null);
  }

  /* ---------- chats, contacts, groups ---------- */

  async typing(_s: Session, id: string, chat: string, state: 'typing' | 'recording' | 'paused'): Promise<void> {
    await this.owa.typing(id, toChatId(chat), state);
  }

  async check(_s: Session, id: string, number: string): Promise<{ exists: boolean; jid: string }> {
    const r = await this.owa.check(id, number);
    return { exists: !!r.exists, jid: toJid(r.whatsappId || `${number}@c.us`) };
  }

  async picture(_s: Session, id: string, jid: string): Promise<string | null> {
    return (await this.owa.picture(id, toChatId(jid))).url || null;
  }

  async media(s: Session, id: string, key: MessageKey): Promise<MediaOut> {
    const full = this.resolve(s, key);
    const chat = toChatId(key.remoteJid) || toChatId(parseMessageId(full).remoteJid);
    if (!chat) throw new HttpError(400, 'message.key.remoteJid required');
    return { data: await this.owa.media(id, chat, full) };
  }

  async chats(_s: Session, id: string, limit: number): Promise<ChatRow[]> {
    const list = await this.owa.chats(id, limit);
    return list
      .map((c) => ({ jid: toJid(c.id), name: c.name || null, timestamp: Number(c.timestamp) || 0, unread: Number(c.unreadCount) || 0 }))
      .sort((a, b) => b.timestamp - a.timestamp)
      .slice(0, limit);
  }

  async history(s: Session, id: string, chat: string, limit: number): Promise<EvoMessageRecord[]> {
    const msgs = await this.owa.history(id, toChatId(chat), limit);
    for (const m of msgs) this.see(s, String(m.id));
    return msgs.map((m) => toRecord(m, s.name));
  }

  private groupRow(g: OwaGroupInfo | { id: string; name: string }, withP: boolean): GroupRow {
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
  }

  async groups(_s: Session, id: string, withParticipants: boolean): Promise<GroupRow[]> {
    const out: GroupRow[] = [];
    for (const g of await this.owa.groups(id)) {
      // Member counts and the announce flag come from the group's own route.
      const info = await this.owa.group(id, g.id).catch(() => null);
      out.push(this.groupRow(info || g, withParticipants));
    }
    return out;
  }

  async group(_s: Session, id: string, jid: string): Promise<GroupRow> {
    return this.groupRow(await this.owa.group(id, jid), true);
  }
}
