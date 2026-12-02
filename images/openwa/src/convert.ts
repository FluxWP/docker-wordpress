import type { ContextInfo, EvoMessage, EvoMessageRecord, MessageKey, MessageStatus } from './contract.ts';
import type { OwaMessage } from './openwa.ts';

/*
 * OpenWA message objects → Evolution / Baileys shapes, and back.
 * OpenWA ids (whatsapp-web.js engine): chats "905301234567@c.us", groups "…@g.us", LID "…@lid";
 *   messages "true_905301234567@c.us_3EB0ABC…[_participant@c.us]". The Baileys engine uses bare ids.
 * Evolution: chats "905301234567@s.whatsapp.net", message key { remoteJid, fromMe, id, participant }.
 */

/** Phone, "+90 530…", "…@s.whatsapp.net", "…@c.us", "…@g.us", "…@lid" → OpenWA chat id. */
export function toChatId(input: string): string {
  const s = String(input || '').trim();
  if (!s) return '';
  if (s.includes('@')) return s.replace(/@s\.whatsapp\.net$/, '@c.us').replace(/:\d+@/, '@');
  const d = s.replace(/\D/g, '');
  return d ? `${d}@c.us` : '';
}

/** OpenWA chat id → Evolution jid. */
export function toJid(chatId: string): string {
  return String(chatId || '').replace(/@c\.us$/, '@s.whatsapp.net');
}

/** "true_9053…@c.us_ABC[_part@c.us]" → key. A bare id comes back with an empty remoteJid. */
export function parseMessageId(serialized: string): MessageKey {
  const s = String(serialized || '');
  const m = /^(true|false)_([^_]+@[^_]+)_([^_]+)(?:_(.+))?$/.exec(s);
  if (!m) return { remoteJid: '', fromMe: false, id: s };
  const key: MessageKey = { remoteJid: toJid(m[2]), fromMe: m[1] === 'true', id: m[3] };
  if (m[4]) key.participant = toJid(m[4]);
  return key;
}

/** Evolution key → whatsapp-web.js serialized id (used when the bridge has not seen the message). */
export function serializeKey(key: Partial<MessageKey> & { id: string }): string {
  if (/^(true|false)_/.test(key.id)) return key.id;
  const chat = toChatId(key.remoteJid || '');
  if (!chat) return key.id;
  let s = `${key.fromMe ? 'true' : 'false'}_${chat}_${key.id}`;
  if (key.participant && !key.fromMe && chat.endsWith('@g.us')) s += `_${toChatId(key.participant)}`;
  return s;
}

/** OpenWA canonical status / legacy ack → Evolution status. */
export function evoStatus(status: unknown, ack?: unknown): MessageStatus {
  switch (String(status || '')) {
    case 'pending':
      return 'PENDING';
    case 'sent':
      return 'SERVER_ACK';
    case 'delivered':
      return 'DELIVERY_ACK';
    case 'read':
      return 'READ';
    case 'played':
      return 'PLAYED';
    case 'failed':
      return 'ERROR';
  }
  switch (Number(ack)) {
    case -1:
      return 'ERROR';
    case 0:
      return 'PENDING';
    case 2:
      return 'DELIVERY_ACK';
    case 3:
      return 'READ';
    case 4:
      return 'PLAYED';
    default:
      return 'SERVER_ACK';
  }
}

export const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'voice', 'document', 'sticker']);

/** Message body in Baileys shape. */
export function toEvoMessage(m: OwaMessage): { message: EvoMessage; messageType: string } {
  const ctx: ContextInfo = {};
  if (m.quotedMessage?.id) {
    const q = parseMessageId(m.quotedMessage.id);
    ctx.stanzaId = q.id;
    if (q.participant || q.remoteJid) ctx.participant = q.participant || q.remoteJid;
    ctx.quotedMessage = m.quotedMessage.body ? { conversation: m.quotedMessage.body } : {};
  }
  if (m.mentionedIds?.length) ctx.mentionedJid = m.mentionedIds.map((j) => toJid(String(j)));
  const withCtx = <T extends object>(o: T): T => (Object.keys(ctx).length ? { ...o, contextInfo: ctx } : o);
  const body = String(m.body ?? '');
  const caption = MEDIA_TYPES.has(String(m.type)) ? body || m.caption || undefined : undefined;
  const media = {
    caption,
    mimetype: m.media?.mimetype || undefined,
    fileName: m.media?.filename || undefined,
    fileLength: m.media?.sizeBytes || undefined,
  };
  switch (String(m.type)) {
    case 'text':
      if (Object.keys(ctx).length) return { message: { extendedTextMessage: withCtx({ text: body }) }, messageType: 'extendedTextMessage' };
      return { message: { conversation: body }, messageType: 'conversation' };
    case 'image':
      return { message: { imageMessage: withCtx(media) }, messageType: 'imageMessage' };
    case 'video':
      return { message: { videoMessage: withCtx(media) }, messageType: 'videoMessage' };
    case 'audio':
    case 'voice':
      return { message: { audioMessage: withCtx({ ...media, caption: undefined, ptt: m.type === 'voice' }) }, messageType: 'audioMessage' };
    case 'document':
      return { message: { documentMessage: withCtx({ ...media, title: media.fileName }) }, messageType: 'documentMessage' };
    case 'sticker':
      return { message: { stickerMessage: { mimetype: media.mimetype || 'image/webp' } }, messageType: 'stickerMessage' };
    case 'location':
      return {
        message: {
          locationMessage: {
            degreesLatitude: Number(m.location?.latitude) || 0,
            degreesLongitude: Number(m.location?.longitude) || 0,
            name: m.location?.description || undefined,
            address: m.location?.address || undefined,
          },
        },
        messageType: 'locationMessage',
      };
    case 'contact': {
      const name = /^FN:(.*)$/m.exec(body)?.[1]?.trim() || '';
      return { message: { contactMessage: { displayName: name, vcard: body } }, messageType: 'contactMessage' };
    }
    case 'poll':
      return {
        message: {
          pollCreationMessage: {
            name: String(m.poll?.name || body),
            options: (m.poll?.options || []).map((o) => ({ optionName: typeof o === 'string' ? o : String(o?.name || '') })),
          },
        },
        messageType: 'pollCreationMessage',
      };
    default:
      return { message: { conversation: body.length < 65536 ? body : '' }, messageType: 'conversation' };
  }
}

/** Evolution key of an OpenWA message. */
export function keyOf(m: Pick<OwaMessage, 'id' | 'chatId' | 'fromMe' | 'isGroup' | 'author' | 'from' | 'to'>): MessageKey {
  const key = parseMessageId(String(m.id));
  if (!key.remoteJid) {
    key.remoteJid = toJid(String(m.chatId || (m.fromMe ? m.to : m.from) || ''));
    key.fromMe = !!m.fromMe;
  }
  if (!key.participant && m.isGroup && !key.fromMe && m.author) key.participant = toJid(String(m.author));
  return key;
}

/** Full Evolution record (messages.upsert / send.message data, findMessages record). */
export function toRecord(m: OwaMessage, instance: string, base64 = ''): EvoMessageRecord {
  const key = keyOf(m);
  const { message, messageType } = toEvoMessage(m);
  if (base64) message.base64 = base64;
  const t = Number(m.timestamp) || Math.floor(Date.now() / 1000);
  return {
    key,
    pushName: key.fromMe ? '' : String(m.contact?.pushName || m.contact?.name || ''),
    status: key.fromMe ? evoStatus(m.status, m.ack) : 'DELIVERY_ACK',
    message,
    messageType,
    messageTimestamp: t > 1e12 ? Math.floor(t / 1000) : t,
    instanceId: instance,
    source: 'flx-openwa',
  };
}

/** Classifies a media argument. Local file paths are refused. */
export function mediaKind(media: string): 'url' | 'dataurl' | 'base64' | 'invalid' {
  const s = String(media || '').trim();
  if (/^https?:\/\//i.test(s)) return 'url';
  if (/^data:[\w.+-]+\/[\w.+-]+(;[\w=.-]+)*;base64,/i.test(s)) return 'dataurl';
  if (s.length > 16 && /^[A-Za-z0-9+/=\s]+$/.test(s.slice(0, 4096))) return 'base64';
  return 'invalid';
}

/** Data URL → { mime, base64 }. */
export function splitDataUrl(dataUrl: string): { mime: string; base64: string } {
  const i = dataUrl.indexOf(',');
  return { mime: dataUrl.slice(5, i).split(';')[0] || 'application/octet-stream', base64: dataUrl.slice(i + 1) };
}
