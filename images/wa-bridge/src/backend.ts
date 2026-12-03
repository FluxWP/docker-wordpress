import type { IncomingHttpHeaders } from 'node:http';
import type { BridgeSource, EvoMessageRecord, GroupRow, Integration, MediaType, MessageKey, SendStatusBody } from './contract.ts';
import type { BackendKind } from './config.ts';
import type { Session } from './session.ts';

/*
 * What a WhatsApp server must offer for the bridge to serve Evolution v2 in front of it.
 * The Evolution side (routes, auth, instances, WordPress webhooks) lives in server.ts / session.ts and is
 * the same for every backend; a backend turns those calls into its own REST API and its own webhooks
 * back into Evolution events (Session.emit). All jids that cross this interface are Evolution jids
 * ("…@s.whatsapp.net", "…@g.us"); every method that takes `id` gets the backend session id from Session.need().
 */

/** Outgoing media: an http(s) URL the backend may fetch, or the bytes as base64. */
export interface MediaIn {
  url?: string;
  base64?: string;
  mimetype?: string;
}

/** Evolution key of the message being answered (quoted). */
export type QuotedKey = Partial<MessageKey> & { id: string };

/** A message the backend has just sent. */
export interface SentRef {
  /** Backend message id; Evolution key.id is derived from it by Session.sentRecord(). */
  id: string;
  timestamp?: number;
}

export interface ChatRow {
  jid: string;
  name: string | null;
  /** Last activity, unix seconds. */
  timestamp: number;
  unread: number;
}

export interface MediaOut {
  data: Buffer;
  mimetype?: string;
  fileName?: string;
}

/** A webhook the backend posted to the bridge, after verification. */
export interface InboundEvent {
  /** Backend session id (OpenWA uuid, GOWA device id) or the account jid when that is all there is. */
  sessionId: string;
  jid?: string;
  event: string;
  data: Record<string, unknown>;
}

export interface Backend {
  readonly kind: BackendKind;
  readonly integration: Integration;
  readonly source: BridgeSource;
  /** Route the backend posts its webhooks to. */
  readonly hookPath: string;
  /** true when the backend reports messages sent through its API back as webhooks (then send.message comes from there). */
  readonly echoesSends: boolean;

  /** Engine name for the instance row and /healthz ("whatsapp-web.js", "baileys", "whatsmeow"). */
  engine(): string;
  /** Waits for the backend and reads its engine. */
  boot(): Promise<void>;

  /* ---------- session lifecycle (one Evolution instance = one backend session) ---------- */

  /** Backend session id; creates the session (and its webhook) on first use. */
  sid(s: Session): Promise<string>;
  /** Points the session's webhook at this bridge (idempotent). */
  ensureHook(s: Session): Promise<void>;
  /** Reads the session state into s (Session.update); forgets a session the backend no longer has. */
  refresh(s: Session): Promise<void>;
  /** Starts login: fills s.qr (data URL) or, with a number, s.pairingCode. Returns at once when already open. */
  connect(s: Session, number: string): Promise<void>;
  restart(s: Session): Promise<void>;
  /** Logs the WhatsApp account out; the session stays and can be paired again. */
  logout(s: Session): Promise<void>;
  /** Removes the session from the backend. */
  destroy(s: Session): Promise<void>;

  /* ---------- webhooks from the backend ---------- */

  /** Checks the webhook signature. */
  verify(headers: IncomingHttpHeaders, raw: Buffer): boolean;
  /** Webhook body → event, or null to acknowledge and ignore (e.g. a test ping). */
  parse(body: Record<string, unknown>): InboundEvent | null;
  /** Turns one backend event into Evolution webhooks (s.emit). */
  onEvent(s: Session, event: string, data: Record<string, unknown>): Promise<void>;

  /* ---------- messages ---------- */

  sendText(s: Session, id: string, o: { chat: string; text: string; mentions: string[]; linkPreview: boolean; quoted?: QuotedKey }): Promise<SentRef>;
  sendMedia(
    s: Session,
    id: string,
    o: { chat: string; type: MediaType; media: MediaIn; caption?: string; fileName?: string; ptt?: boolean; quoted?: QuotedKey },
  ): Promise<SentRef>;
  /** Status (story); returns the status message id. */
  sendStatus(s: Session, id: string, b: SendStatusBody, media?: MediaIn): Promise<string>;
  react(s: Session, id: string, key: MessageKey, emoji: string): Promise<void>;
  edit(s: Session, id: string, key: MessageKey, text: string): Promise<void>;
  /** Delete for everyone. */
  revoke(s: Session, id: string, key: MessageKey): Promise<void>;
  read(s: Session, id: string, keys: MessageKey[]): Promise<void>;
  /** Evolution key.id of a backend message id (OpenWA ids carry the chat; GOWA ids are already short). */
  keyId(full: string): string;

  /* ---------- chats, contacts, groups ---------- */

  typing(s: Session, id: string, chat: string, state: 'typing' | 'recording' | 'paused'): Promise<void>;
  /** Number check; exists false only when the backend is sure. */
  check(s: Session, id: string, number: string): Promise<{ exists: boolean; jid: string }>;
  picture(s: Session, id: string, jid: string): Promise<string | null>;
  media(s: Session, id: string, key: MessageKey): Promise<MediaOut>;
  /** Chats, newest first. */
  chats(s: Session, id: string, limit: number): Promise<ChatRow[]>;
  /** Recent messages of one chat as Evolution records (any order). */
  history(s: Session, id: string, chat: string, limit: number): Promise<EvoMessageRecord[]>;
  groups(s: Session, id: string, withParticipants: boolean): Promise<GroupRow[]>;
  group(s: Session, id: string, jid: string): Promise<GroupRow>;
  /** Disappearing messages for a whole chat (seconds, 0 = off). Optional: a backend without it answers 501. */
  disappearing?(s: Session, id: string, chat: string, seconds: number): Promise<void>;
}
