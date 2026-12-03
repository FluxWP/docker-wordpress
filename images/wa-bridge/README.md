# Flux WhatsApp bridge

`flx-wa-bridge` (image `ghcr.io/fluxwp/wordpress:wa-bridge-node22`, also tagged `openwa-node22`) serves the
Evolution API v2 subset FluxWP uses in front of a WhatsApp server, so Flux Mail and Flux Chat treat it like
Evolution. `FLX_BRIDGE_BACKEND` picks the server:

| Backend | Stack | WordPress type |
| :-- | :-- | :-- |
| `openwa` (default) | [`images/openwa`](../openwa/README.md): OpenWA (whatsapp-web.js or Baileys) | WhatsApp · OpenWA |
| `gowa` | [`images/gowa`](../gowa/README.md): GOWA (whatsmeow) | WhatsApp · GOWA |

## Layout

- `src/contract.ts`: the Evolution request, response and webhook shapes (the contract with WordPress).
- `src/server.ts`, `src/session.ts`, `src/webhook.ts`: routes, auth, instances and the ordered WordPress
  webhook queue; the same for every backend.
- `src/backend.ts`: what a backend implements (session lifecycle, its webhooks → Evolution events, messages,
  chats, groups).
- `src/openwa/*`, `src/gowa/*`: the typed REST client, the conversions and the backend of each server.

TypeScript with no runtime dependencies; Node 22 runs it directly (`--experimental-strip-types`).

## Development

```bash
cd images/wa-bridge
npm ci
npm run typecheck
npm test          # fake OpenWA / fake GOWA + fake WordPress, real bridge
```

## Instance settings (`/settings/find|set/:instance`)

Stored per instance. Applied by the bridge: `groupsIgnore` (group events are not sent to the webhook), `readMessages` (incoming chat messages are marked read) and `readStatus` (incoming status updates are marked read). `rejectCall`, `msgCall`, `alwaysOnline` and `syncFullHistory` are stored only: the OpenWA and GOWA APIs have no call-reject, always-online or history-sync endpoint the bridge can use. `GET /settings/find` lists what is applied in `applied`; Flux Mail greys out the rest.

## Disappearing messages (`/chat/updateDisappearing/:instance`)

`{ "number", "expiration" }`, with `expiration` in seconds: 0 (off), 86400, 604800 or 7776000. It sets the timer for the whole chat (both sides). Flux Chat uses it for staff chats. GOWA supports it (`POST /chat/{jid}/disappearing`). OpenWA answers 501, because it has a timer only for groups (Baileys engine); Flux Chat then does not try that connection again for a day.
