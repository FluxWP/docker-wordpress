import { readSettings, Store, VERSION } from './config.ts';
import type { Backend } from './backend.ts';
import { GowaBackend } from './gowa/backend.ts';
import { OpenWaBackend } from './openwa/backend.ts';
import { App } from './server.ts';
import { WebhookQueue } from './webhook.ts';

/*
 * flx-wa-bridge: Evolution API v2 compatible bridge for FluxWP in front of a WhatsApp server.
 * FLX_BRIDGE_BACKEND=openwa: OpenWA (https://github.com/rmyndharis/OpenWA)
 * FLX_BRIDGE_BACKEND=gowa:   GOWA (https://github.com/aldinokemal/go-whatsapp-web-multidevice)
 * WordPress (Flux Mail / Flux Chat) talks Evolution to this service; the bridge talks the backend's REST API
 * and turns the backend's signed webhooks into Evolution webhooks.
 */

const settings = readSettings();
const gowa = settings.backend === 'gowa';
const missing = [
  ['FLX_BRIDGE_KEY', settings.apiKey, 16],
  [gowa ? 'GOWA_BASIC_AUTH' : 'OPENWA_API_KEY', settings.upstreamKey, gowa ? 3 : 16],
  [gowa ? 'GOWA_WEBHOOK_SECRET' : 'OPENWA_WEBHOOK_SECRET', settings.hookSecret, 16],
].filter(([, v, min]) => !v || String(v).length < Number(min));
if (missing.length) {
  console.error(`flx-wa-bridge: set ${missing.map(([k]) => k).join(', ')} (secrets 16+ characters)`);
  process.exit(1);
}

const store = new Store(settings.dataDir);
const hooks = new WebhookQueue({ publicUrl: settings.publicUrl, server: `flx-${settings.backend}` });
const backend: Backend = gowa ? new GowaBackend(settings) : new OpenWaBackend(settings);
const app = new App({ settings, store, hooks, backend });
const server = app.listen(settings.port);
console.log(`flx-wa-bridge ${VERSION} on :${settings.port}, ${settings.backend} at ${settings.upstreamUrl}`);
void app.boot().then(() => console.log(`${settings.backend} engine: ${backend.engine() || 'unknown'}`));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    server.close();
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
