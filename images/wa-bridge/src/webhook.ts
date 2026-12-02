import type { WebhookConfig, WebhookEvent, WebhookEventMap, EventName } from './contract.ts';
import { EVENTS } from './contract.ts';
import { EVOLUTION_COMPAT } from './config.ts';

/*
 * Evolution webhook body: { event: 'messages.upsert', instance, data, date_time, sender, server_url, apikey }.
 * One ordered queue per instance; a failed POST is tried 3 times. "byEvents" appends /messages-upsert to the URL.
 */

export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

interface Job {
  url: string;
  body: string;
  event: string;
}

export function normalizeHook(w: Record<string, unknown> | undefined): WebhookConfig {
  const src = w || {};
  const events = Array.isArray(src.events) ? (src.events.filter((e) => (EVENTS as readonly string[]).includes(String(e))) as EventName[]) : [];
  return {
    enabled: src.enabled !== false && !!src.url,
    url: String(src.url || ''),
    events,
    base64: src.webhookBase64 !== false && src.base64 !== false,
    byEvents: !!(src.webhookByEvents || src.byEvents),
  };
}

export function hookJson(h: WebhookConfig | undefined) {
  const w = h || normalizeHook(undefined);
  return { enabled: !!w.enabled, url: w.url, events: w.events, webhookBase64: w.base64, webhookByEvents: w.byEvents };
}

export class WebhookQueue {
  private queues = new Map<string, { busy: boolean; list: Job[] }>();
  private last = new Map<string, { at: number; error: string }>();
  private fetcher: Fetcher;
  private publicUrl: string;
  private retryMs: number;
  private server: string;

  constructor(opts: { fetcher?: Fetcher; publicUrl?: string; retryMs?: number; server?: string } = {}) {
    this.fetcher = opts.fetcher || ((url, init) => fetch(url, init));
    this.publicUrl = opts.publicUrl || '';
    this.retryMs = opts.retryMs ?? 2000;
    this.server = opts.server || 'flx-openwa';
  }

  emit<E extends WebhookEvent>(instance: string, hook: WebhookConfig | undefined, token: string, event: E, data: WebhookEventMap[E], sender = ''): void {
    if (!hook || !hook.enabled || !hook.url) return;
    const upper = event.toUpperCase().replace(/\./g, '_') as EventName;
    if (hook.events.length && !hook.events.includes(upper)) return;
    const body = JSON.stringify({
      event,
      instance,
      data,
      destination: hook.url,
      date_time: new Date().toISOString(),
      sender,
      server_url: this.publicUrl,
      apikey: token,
      server: this.server,
      version: EVOLUTION_COMPAT,
    });
    const url = hook.byEvents ? `${hook.url.replace(/\/$/, '')}/${event.replace(/\./g, '-')}` : hook.url;
    let q = this.queues.get(instance);
    if (!q) this.queues.set(instance, (q = { busy: false, list: [] }));
    if (q.list.length > 500) q.list.shift(); // the site is down for long: drop the oldest
    q.list.push({ url, body, event });
    void this.pump(instance, q);
  }

  private async pump(instance: string, q: { busy: boolean; list: Job[] }): Promise<void> {
    if (q.busy) return;
    q.busy = true;
    while (q.list.length) {
      const job = q.list[0];
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const r = await this.fetcher(job.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'User-Agent': this.server },
            body: job.body,
            signal: AbortSignal.timeout(30000),
          });
          if (r.ok || (r.status >= 400 && r.status < 500 && r.status !== 429)) {
            this.last.set(instance, { at: Date.now(), error: r.ok ? '' : `HTTP ${r.status}` });
            break;
          }
          throw new Error(`HTTP ${r.status}`);
        } catch (e) {
          this.last.set(instance, { at: Date.now(), error: (e as Error).message });
          if (attempt === 3) {
            console.warn(`[webhook] ${instance} ${job.event}: ${(e as Error).message}`);
            break;
          }
          await new Promise((ok) => setTimeout(ok, attempt * this.retryMs));
        }
      }
      q.list.shift();
    }
    q.busy = false;
  }

  pending(instance: string): number {
    return this.queues.get(instance)?.list.length || 0;
  }

  lastDelivery(instance: string): { at: number; error: string } | null {
    return this.last.get(instance) || null;
  }

  async drain(instance: string, timeoutMs = 2000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (this.pending(instance) && Date.now() < until) await new Promise((ok) => setTimeout(ok, 10));
  }
}
