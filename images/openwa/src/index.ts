import { readSettings, Store, VERSION } from './config.ts';
import { OpenWa } from './openwa.ts';
import { App } from './server.ts';
import { WebhookQueue } from './webhook.ts';

/*
 * flx-openwa: Evolution API v2 compatible bridge in front of OpenWA (https://github.com/rmyndharis/OpenWA).
 * WordPress (Flux Mail / Flux Chat) talks Evolution to this service; it talks OpenWA's REST API and turns
 * OpenWA's signed webhooks into Evolution webhooks.
 */

const settings = readSettings();
const missing = [
  ['FLX_OPENWA_KEY', settings.apiKey],
  ['OPENWA_API_KEY', settings.openwaKey],
  ['OPENWA_WEBHOOK_SECRET', settings.hookSecret],
].filter(([, v]) => !v || String(v).length < 16);
if (missing.length) {
  console.error(`flx-openwa: set ${missing.map(([k]) => k).join(', ')} (16+ characters each)`);
  process.exit(1);
}

const store = new Store(settings.dataDir);
const hooks = new WebhookQueue({ publicUrl: settings.publicUrl });
const owa = new OpenWa(settings.openwaUrl, settings.openwaKey);
const app = new App({ settings, store, hooks, owa });
const server = app.listen(settings.port);
console.log(`flx-openwa ${VERSION} on :${settings.port}, OpenWA at ${settings.openwaUrl}`);
void app.boot().then(() => console.log(`OpenWA engine: ${app.engine || 'unknown'}`));

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    server.close();
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
