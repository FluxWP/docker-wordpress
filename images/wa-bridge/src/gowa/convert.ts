import type { ContextInfo, EvoMessage, EvoMessageRecord, MessageKey, MessageStatus } from '../contract.ts';
import { mimeOf, toEvoJid, unixSeconds } from '../convert.ts';
import type { GowaChatMessage } from './client.ts';

/*
 * GOWA webhook payloads and stored messages → Evolution / Baileys shapes.
 * GOWA already speaks whatsmeow jids ("…@s.whatsapp.net", "…@g.us") and short message ids, so keys map 1:1.
 * Media: with WHATSAPP_AUTO_DOWNLOAD_MEDIA (default) a field holds "statics/media/<unix>-<uuid>-<name>" or
 * { path, caption }; without it { url } (WhatsApp's encrypted URL, useless here).
 */

/** Message payload of the "message" webhook (the fields the bridge reads). */
export interface GowaMessagePayload {
  id: string;
  chat_id: string;
  from?: string;
  from_name?: string;
  sender_display_name?: string;
  timestamp?: string;
  is_from_me?: boolean;
  body?: string;
  replied_to_id?: string;
  quoted_body?: string;
  replied_to_sender?: string;
  mentions?: string[];
  image?: GowaMediaField;
  video?: GowaMediaField;
  video_note?: GowaMediaField;
  audio?: GowaMediaField;
  document?: GowaMediaField;
  sticker?: GowaMediaField;
  location?: { degreesLatitude?: number; degreesLongitude?: number; name?: string; address?: string };
  live_location?: { degreesLatitude?: number; degreesLongitude?: number };
  contact?: { displayName?: string; vcard?: string };
  contacts_array?: Array<{ displayName?: string; vcard?: string }>;
  poll?: { type?: string; question?: string; options?: Array<{ name?: string } | string> };
  view_once?: boolean;
}

export type GowaMediaField = string | { path?: string; caption?: string; url?: string; filename?: string };

export const MEDIA_FIELDS = ['image', 'video', 'video_note', 'audio', 'document', 'sticker'] as const;
export type MediaField = (typeof MEDIA_FIELDS)[number];

/** The media of a payload: which field and the GOWA path of the downloaded file (or ""). */
export function mediaOf(p: GowaMessagePayload): { field: MediaField; path: string; caption: string; fileName: string } | null {
  for (const field of MEDIA_FIELDS) {
    const v = p[field];
    if (!v) continue;
    const path = typeof v === 'string' ? v : String(v.path || '');
    const caption = typeof v === 'string' ? '' : String(v.caption || '');
    const named = typeof v === 'string' ? '' : String(v.filename || '');
    return { field, path, caption, fileName: named || fileNameOf(path) };
  }
  return null;
}

/** "statics/media/1752404751-ad9e37ac-c658-4fe5-8d25-ba4a3f4d58fd-report.pdf" → "report.pdf" ("" when only the uuid is there). */
export function fileNameOf(path: string): string {
  const base = String(path || '').split('/').pop() || '';
  const m = /^\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-?(.*)$/i.exec(base);
  if (!m) return base;
  return m[1] && !/^\.[A-Za-z0-9]+$/.test(m[1]) ? m[1] : '';
}

/** GOWA receipt_type → Evolution status. */
export function receiptStatus(t: unknown): MessageStatus {
  switch (String(t || '')) {
    case 'read':
    case 'read-self':
      return 'READ';
    case 'played':
    case 'played-self':
      return 'PLAYED';
    case 'sender':
    case 'server-error':
      return String(t) === 'server-error' ? 'ERROR' : 'SERVER_ACK';
    default:
      return 'DELIVERY_ACK';
  }
}

/** Message body in Baileys shape. */
export function toEvoMessage(p: GowaMessagePayload): { message: EvoMessage; messageType: string } {
  const ctx: ContextInfo = {};
  if (p.replied_to_id) {
    ctx.stanzaId = p.replied_to_id;
    if (p.replied_to_sender) ctx.participant = toEvoJid(p.replied_to_sender);
    ctx.quotedMessage = p.quoted_body ? { conversation: p.quoted_body } : {};
  }
  if (p.mentions?.length) ctx.mentionedJid = p.mentions.map((j) => toEvoJid(String(j)));
  const withCtx = <T extends object>(o: T): T => (Object.keys(ctx).length ? { ...o, contextInfo: ctx } : o);
  const body = String(p.body ?? '');
  const media = mediaOf(p);
  if (media) {
    const mimetype = mimeOf(media.path || media.fileName) || undefined;
    const caption = media.caption || body || undefined;
    switch (media.field) {
      case 'image':
        return { message: { imageMessage: withCtx({ caption, mimetype: mimetype || 'image/jpeg' }) }, messageType: 'imageMessage' };
      case 'video':
      case 'video_note':
        return { message: { videoMessage: withCtx({ caption, mimetype: mimetype || 'video/mp4' }) }, messageType: 'videoMessage' };
      case 'audio': {
        const mt = mimetype || 'audio/ogg; codecs=opus';
        return { message: { audioMessage: withCtx({ mimetype: mt, ptt: /ogg|opus/.test(mt) }) }, messageType: 'audioMessage' };
      }
      case 'document':
        return {
          message: { documentMessage: withCtx({ caption: media.caption || undefined, mimetype: mimetype || 'application/octet-stream', fileName: media.fileName || undefined, title: media.fileName || undefined }) },
          messageType: 'documentMessage',
        };
      case 'sticker':
        return { message: { stickerMessage: { mimetype: 'image/webp' } }, messageType: 'stickerMessage' };
    }
  }
  const loc = p.location || p.live_location;
  if (loc) {
    const named = p.location || {};
    return {
      message: {
        locationMessage: {
          degreesLatitude: Number(loc.degreesLatitude) || 0,
          degreesLongitude: Number(loc.degreesLongitude) || 0,
          name: named.name || undefined,
          address: named.address || undefined,
        },
      },
      messageType: 'locationMessage',
    };
  }
  if (p.contact) return { message: { contactMessage: { displayName: String(p.contact.displayName || ''), vcard: String(p.contact.vcard || '') } }, messageType: 'contactMessage' };
  if (p.contacts_array?.length) {
    return {
      message: { contactsArrayMessage: { contacts: p.contacts_array.map((c) => ({ displayName: String(c.displayName || ''), vcard: String(c.vcard || '') })) } },
      messageType: 'contactsArrayMessage',
    };
  }
  if (p.poll?.question && (p.poll.type || 'creation') === 'creation') {
    return {
      message: { pollCreationMessage: { name: p.poll.question, options: (p.poll.options || []).map((o) => ({ optionName: typeof o === 'string' ? o : String(o?.name || '') })) } },
      messageType: 'pollCreationMessage',
    };
  }
  if (Object.keys(ctx).length) return { message: { extendedTextMessage: withCtx({ text: body }) }, messageType: 'extendedTextMessage' };
  return { message: { conversation: body }, messageType: 'conversation' };
}

/** Evolution key of a GOWA message. */
export function keyOf(p: { id: string; chat_id: string; from?: string; is_from_me?: boolean }): MessageKey {
  const remoteJid = toEvoJid(p.chat_id);
  const key: MessageKey = { remoteJid, fromMe: !!p.is_from_me, id: String(p.id) };
  if (remoteJid.endsWith('@g.us') && !key.fromMe && p.from) key.participant = toEvoJid(p.from);
  return key;
}

export function toRecord(p: GowaMessagePayload, instance: string, base64 = ''): EvoMessageRecord {
  const key = keyOf(p);
  const { message, messageType } = toEvoMessage(p);
  if (base64) message.base64 = base64;
  return {
    key,
    pushName: key.fromMe ? '' : String(p.from_name || p.sender_display_name || ''),
    status: key.fromMe ? 'SERVER_ACK' : 'DELIVERY_ACK',
    message,
    messageType,
    messageTimestamp: unixSeconds(p.timestamp),
    instanceId: instance,
    source: 'flx-gowa',
  };
}

/** Stored message (chat history) → Evolution record. Media files are not downloaded here. */
export function historyRecord(m: GowaChatMessage, instance: string): EvoMessageRecord {
  const p: GowaMessagePayload = {
    id: m.id,
    chat_id: m.chat_jid,
    from: m.sender_jid,
    from_name: m.sender_display_name,
    timestamp: m.timestamp,
    is_from_me: m.is_from_me,
    body: m.content || '',
  };
  const type = String(m.media_type || '');
  const field = (type === 'ptt' || type === 'voice' ? 'audio' : type) as MediaField;
  if ((MEDIA_FIELDS as readonly string[]).includes(field)) p[field] = { path: '', caption: m.content || '', filename: m.filename || '' };
  return toRecord(p, instance);
}
