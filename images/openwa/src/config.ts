import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual, createHash } from 'node:crypto';
import type { WebhookConfig } from './contract.ts';

export const VERSION = '0.1.0';
/** Evolution API version FluxWP checks against. */
export const EVOLUTION_COMPAT = '2.3.0';

export interface InstanceConfig {
  token: string;
  createdAt: number;
  webhook?: WebhookConfig;
  /** OpenWA session id (uuid) and the webhook registered on it. */
  sessionId?: string;
  owaHookId?: string;
}

export interface Settings {
  port: number;
  /** Global key WordPress sends in the "apikey" header (Evolution's AUTHENTICATION_API_KEY). */
  apiKey: string;
  dataDir: string;
  /** Public address of this bridge, sent as server_url in webhooks. */
  publicUrl: string;
  /** OpenWA API, e.g. http://openwa:2785. */
  openwaUrl: string;
  /** OpenWA admin API key (its API_MASTER_KEY). */
  openwaKey: string;
  /** Address OpenWA posts its webhooks to (this bridge, seen from the OpenWA container). */
  selfUrl: string;
  /** HMAC secret of those webhooks. */
  hookSecret: string;
  maxMediaMb: number;
}

export function readSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const port = Number(env.PORT) || 3000;
  return {
    port,
    apiKey: String(env.FLX_OPENWA_KEY || ''),
    dataDir: String(env.FLX_OPENWA_DATA_DIR || '/data'),
    publicUrl: String(env.FLX_OPENWA_PUBLIC_URL || ''),
    openwaUrl: String(env.OPENWA_URL || 'http://openwa:2785'),
    openwaKey: String(env.OPENWA_API_KEY || ''),
    selfUrl: String(env.FLX_OPENWA_SELF_URL || `http://bridge:${port}`),
    hookSecret: String(env.OPENWA_WEBHOOK_SECRET || ''),
    maxMediaMb: Math.max(1, Number(env.FLX_OPENWA_MAX_MEDIA_MB) || 64),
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
