import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual, createHash } from 'node:crypto';
import type { WebhookConfig } from './contract.ts';

export const VERSION = '0.5.0';
/** Evolution API version FluxWP checks against. */
export const EVOLUTION_COMPAT = '2.3.0';

export type BackendKind = 'openwa' | 'gowa';

export interface InstanceConfig {
  token: string;
  createdAt: number;
  webhook?: WebhookConfig;
  /** Session id on the backend (OpenWA: uuid; GOWA: the device id, same as the instance name). */
  sessionId?: string;
  /** Id of the webhook the bridge registered on that session (OpenWA only). */
  hookId?: string;
  /** Evolution /settings values (rejectCall, msgCall, groupsIgnore, alwaysOnline, readMessages, readStatus, syncFullHistory). */
  settings?: InstanceSettings;
}

export interface InstanceSettings {
  rejectCall: boolean;
  msgCall: string;
  groupsIgnore: boolean;
  alwaysOnline: boolean;
  readMessages: boolean;
  readStatus: boolean;
  syncFullHistory: boolean;
}

/** Settings the bridge really applies; the others are stored and returned only (WordPress greys them out). */
export const SETTINGS_APPLIED = ['groupsIgnore', 'readMessages', 'readStatus'] as const;

/** Keys of an incoming message that the readMessages / readStatus settings want marked read (status updates are "status@broadcast"). */
export function autoReadKeys(settings: InstanceSettings | undefined, event: string, data: unknown): Array<{ remoteJid: string; id: string; fromMe: boolean; participant?: string }> {
  if (!settings || event !== 'messages.upsert') return [];
  const out: Array<{ remoteJid: string; id: string; fromMe: boolean; participant?: string }> = [];
  for (const rec of Array.isArray(data) ? data : [data]) {
    const key = (rec as { key?: { remoteJid?: string; id?: string; fromMe?: boolean; participant?: string } } | null)?.key;
    if (!key?.id || !key.remoteJid || key.fromMe) continue;
    const status = key.remoteJid === 'status@broadcast';
    if (status ? settings.readStatus : settings.readMessages) out.push({ remoteJid: key.remoteJid, id: key.id, fromMe: false, ...(key.participant ? { participant: key.participant } : {}) });
  }
  return out;
}

export function normalizeSettings(src: Record<string, unknown> | undefined): InstanceSettings {
  const o = src || {};
  const b = (k: string) => o[k] === true || o[k] === 'true';
  return {
    rejectCall: b('rejectCall'),
    msgCall: String(o.msgCall || '').slice(0, 500),
    groupsIgnore: b('groupsIgnore'),
    alwaysOnline: b('alwaysOnline'),
    readMessages: b('readMessages'),
    readStatus: b('readStatus'),
    syncFullHistory: b('syncFullHistory'),
  };
}

export interface Settings {
  port: number;
  /** Which WhatsApp server is behind this bridge. */
  backend: BackendKind;
  /** Global key WordPress sends in the "apikey" header (Evolution's AUTHENTICATION_API_KEY). */
  apiKey: string;
  dataDir: string;
  /** Public address of this bridge, sent as server_url in webhooks. */
  publicUrl: string;
  /** Backend API, e.g. http://openwa:2785 or http://gowa:3000. */
  upstreamUrl: string;
  /** Backend credential: OpenWA API_MASTER_KEY, or GOWA basic auth "user:password". */
  upstreamKey: string;
  /** Address the backend posts its webhooks to (this bridge, seen from the backend container). */
  selfUrl: string;
  /** HMAC secret of those webhooks. */
  hookSecret: string;
  maxMediaMb: number;
}

/**
 * FLX_BRIDGE_* names, with the 0.1 FLX_OPENWA_* names still read so existing OpenWA stacks keep working.
 * Backend settings: OPENWA_URL / OPENWA_API_KEY / OPENWA_WEBHOOK_SECRET or GOWA_URL / GOWA_BASIC_AUTH / GOWA_WEBHOOK_SECRET.
 */
export function readSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const port = Number(env.PORT) || 3000;
  const pick = (a: string, b: string, d = '') => String(env[a] || env[b] || d);
  const backend: BackendKind = String(env.FLX_BRIDGE_BACKEND || 'openwa').toLowerCase() === 'gowa' ? 'gowa' : 'openwa';
  const gowa = backend === 'gowa';
  return {
    port,
    backend,
    apiKey: pick('FLX_BRIDGE_KEY', 'FLX_OPENWA_KEY'),
    dataDir: pick('FLX_BRIDGE_DATA_DIR', 'FLX_OPENWA_DATA_DIR', '/data'),
    publicUrl: pick('FLX_BRIDGE_PUBLIC_URL', 'FLX_OPENWA_PUBLIC_URL'),
    upstreamUrl: gowa ? String(env.GOWA_URL || 'http://gowa:3000') : String(env.OPENWA_URL || 'http://openwa:2785'),
    upstreamKey: String((gowa ? env.GOWA_BASIC_AUTH : env.OPENWA_API_KEY) || ''),
    selfUrl: pick('FLX_BRIDGE_SELF_URL', 'FLX_OPENWA_SELF_URL', `http://bridge:${port}`),
    hookSecret: String((gowa ? env.GOWA_WEBHOOK_SECRET : env.OPENWA_WEBHOOK_SECRET) || ''),
    maxMediaMb: Math.max(1, Number(env.FLX_BRIDGE_MAX_MEDIA_MB || env.FLX_OPENWA_MAX_MEDIA_MB) || 64),
  };
}

/** Instances and their webhooks, kept in <dataDir>/config.json. */
export class Store {
  file: string;
  instances: Record<string, InstanceConfig> = {};

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, 'config.json');
    try {
      const j = JSON.parse(readFileSync(this.file, 'utf8')) as { instances?: Record<string, InstanceConfig> };
      this.instances = j.instances && typeof j.instances === 'object' ? j.instances : {};
      // 0.1 kept the OpenWA webhook id as owaHookId.
      for (const c of Object.values(this.instances) as Array<InstanceConfig & { owaHookId?: string }>) {
        if (c.owaHookId && !c.hookId) c.hookId = c.owaHookId;
        delete c.owaHookId;
      }
    } catch {
      this.instances = {};
    }
  }

  save(): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ instances: this.instances }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/** Constant time comparison of two secrets. */
export function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
}

/** Instance names become folder names: letters, digits, dash and underscore only. */
export function validName(name: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(name);
}
