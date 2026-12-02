/*
 * The Evolution API v2 subset that FluxWP speaks (Flux Mail, Flux Chat, Flux Social, Flux Chatbot).
 * Same contract as FluxWP/whatsapp-api (flx-wpapi); WordPress treats every "evo" connection type alike,
 * so this file is the single source of the request, response and webhook shapes this bridge returns,
 * whichever WhatsApp server (backend) sits behind it.
 */

/** "source" of message records and "server" of webhooks: which bridge backend produced them. */
export type BridgeSource = 'flx-openwa' | 'flx-gowa';
/** "integration" of instance rows. */
export type Integration = 'WHATSAPP-OPENWA' | 'WHATSAPP-GOWA';

export type ConnectionState = 'open' | 'connecting' | 'close';

/** Baileys style message key, as Evolution sends it. */
export interface MessageKey {
  remoteJid: string;
  fromMe: boolean;
  id: string;
  participant?: string;
}

export interface ContextInfo {
  stanzaId?: string;
  participant?: string;
  quotedMessage?: EvoMessage;
  mentionedJid?: string[];
}

interface MediaFields {
  caption?: string;
  mimetype?: string;
  fileName?: string;
  fileLength?: number;
  seconds?: number;
  contextInfo?: ContextInfo;
}

/** The message body variants FluxWP reads (flx-chat/includes/ingest.php flxc_parse_wa_message). */
export interface EvoMessage {
  conversation?: string;
  extendedTextMessage?: { text: string; contextInfo?: ContextInfo };
  imageMessage?: MediaFields;
  videoMessage?: MediaFields & { gifPlayback?: boolean };
  audioMessage?: MediaFields & { ptt?: boolean };
  documentMessage?: MediaFields & { title?: string };
  stickerMessage?: MediaFields;
  locationMessage?: { degreesLatitude: number; degreesLongitude: number; name?: string; address?: string };
  contactMessage?: { displayName: string; vcard: string };
  contactsArrayMessage?: { displayName?: string; contacts: Array<{ displayName: string; vcard: string }> };
  reactionMessage?: { key: MessageKey; text: string };
  protocolMessage?: { type: 'REVOKE' | 'MESSAGE_EDIT'; key: MessageKey; editedMessage?: EvoMessage };
  pollCreationMessage?: { name: string; options: Array<{ optionName: string }> };
  /** Media as base64 when the webhook asks for it (webhookBase64). */
  base64?: string;
}

export type MessageStatus = 'ERROR' | 'PENDING' | 'SERVER_ACK' | 'DELIVERY_ACK' | 'READ' | 'PLAYED';

/** One message record: messages.upsert / send.message data and findMessages records. */
export interface EvoMessageRecord {
  key: MessageKey;
  pushName: string;
  status: MessageStatus;
  message: EvoMessage;
  messageType: string;
  messageTimestamp: number;
  instanceId: string;
  source: BridgeSource;
}

export interface StatusUpdate {
  keyId: string;
  remoteJid: string;
  fromMe: boolean;
  participant?: string;
  status: MessageStatus;
  instanceId: string;
}

export interface WebhookEventMap {
  'messages.upsert': EvoMessageRecord;
  'send.message': EvoMessageRecord;
  'messages.update': StatusUpdate;
  'messages.delete': { id: string; remoteJid: string; fromMe: boolean };
  'connection.update': { instance: string; state: ConnectionState; statusReason?: number; wuid?: string; profileName?: string };
  'presence.update': { id: string; presences: Record<string, { lastKnownPresence: string; lastSeen?: number }> };
  'qrcode.updated': { qrcode: { instance: string; pairingCode: string | null; code: string; base64: string } };
  'logout.instance': { instance: string; statusReason?: number };
  'remove.instance': { instance: string };
}
export type WebhookEvent = keyof WebhookEventMap;

/** Events FluxWP subscribes to. CONTACTS_* are accepted but never sent (neither backend has contact events). */
export const EVENTS = [
  'MESSAGES_UPSERT',
  'MESSAGES_UPDATE',
  'MESSAGES_DELETE',
  'SEND_MESSAGE',
  'CONNECTION_UPDATE',
  'PRESENCE_UPDATE',
  'CONTACTS_UPSERT',
  'CONTACTS_UPDATE',
  'QRCODE_UPDATED',
  'LOGOUT_INSTANCE',
  'REMOVE_INSTANCE',
] as const;
export type EventName = (typeof EVENTS)[number];

export interface WebhookConfig {
  enabled: boolean;
  url: string;
  events: EventName[];
  base64: boolean;
  byEvents: boolean;
}

/* ---------- Request bodies ---------- */

export interface CreateBody {
  instanceName?: string;
  token?: string;
  qrcode?: boolean;
  number?: string;
  webhook?: Partial<WebhookConfig> & { webhookBase64?: boolean; webhookByEvents?: boolean };
}

export interface SendTextBody {
  number: string;
  text: string;
  delay?: number;
  linkPreview?: boolean;
  mentioned?: string[];
  quoted?: { key?: Partial<MessageKey> };
}

export type MediaType = 'image' | 'video' | 'audio' | 'document';

export interface SendMediaBody {
  number: string;
  mediatype?: MediaType;
  mimetype?: string;
  caption?: string;
  /** http(s) URL, data URL or raw base64. Local paths are refused. */
  media: string;
  fileName?: string;
  delay?: number;
  quoted?: { key?: Partial<MessageKey> };
}

export interface SendAudioBody {
  number: string;
  audio: string;
  delay?: number;
  quoted?: { key?: Partial<MessageKey> };
}

export interface ReactionBody {
  key: MessageKey;
  reaction: string;
}

export interface UpdateMessageBody {
  number?: string;
  key: Partial<MessageKey> & { id: string };
  text: string;
}

export interface SendStatusBody {
  type: 'text' | 'image' | 'video' | 'audio';
  content: string;
  caption?: string;
  backgroundColor?: string;
  font?: number;
}

/** Result of every send call (Evolution returns the stored record). */
export type SendResult = EvoMessageRecord;

export interface QrResponse {
  pairingCode: string | null;
  code: string;
  base64: string;
  count: number;
}

export interface InstanceRow {
  id: string;
  name: string;
  connectionStatus: ConnectionState;
  ownerJid: string | null;
  number: string | null;
  profileName: string | null;
  profilePicUrl: string | null;
  integration: Integration;
  token: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  disconnectionReasonCode: number | null;
  disconnectionObject: string | null;
  /** WhatsApp engine behind this bridge (OpenWA: whatsapp-web.js or baileys; GOWA: whatsmeow). */
  engine: string | null;
}

export interface GroupRow {
  id: string;
  subject: string;
  subjectOwner: string | null;
  size: number;
  creation: number | null;
  desc: string | null;
  announce: boolean;
  restrict: boolean;
  participants?: Array<{ id: string; admin: 'admin' | 'superadmin' | null }>;
}

/** Error with an HTTP status, turned into Evolution's error body by the server. */
export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
