# Flux OpenWA bridge

A second WhatsApp provider for FluxWP, next to Evolution API and Flux WPAPI. It runs
[OpenWA](https://github.com/rmyndharis/OpenWA) (MIT, no license key) and puts a small bridge
(`flx-openwa`) in front of it that speaks the Evolution API v2 subset FluxWP uses. WordPress sees it as
the connection type **WhatsApp · OpenWA** (Flux Mail 1.27.0, Flux Chat 1.76.0) and treats it like Evolution.

```
WordPress ──Evolution v2──▶ bridge :3000 ──REST + X-API-Key──▶ OpenWA :2785 ──▶ WhatsApp Web
WordPress ◀──Evolution webhooks── bridge ◀──signed webhooks (HMAC)── OpenWA
```

- Images: `ghcr.io/rmyndharis/openwa:0.34` and `ghcr.io/fluxwp/wordpress:openwa-node22` (the shared bridge in [`../wa-bridge`](../wa-bridge), same image as `wa-bridge-node22`).
- The bridge has no runtime dependencies; Node 22 runs the TypeScript directly (`--experimental-strip-types`).
- Data: OpenWA keeps sessions in SQLite (`openwa-data`); the bridge keeps instance names, tokens and the
  WordPress webhook in `bridge-data/config.json` (mode 0600).

## Setup (Coolify)

1. **Projects › Add Resource › Docker Compose Empty**, paste [`docker-compose.yaml`](docker-compose.yaml), Save.
2. Give the `bridge` service a domain (Coolify fills `SERVICE_URL_BRIDGE_3000`), then **Deploy**.
3. Copy `SERVICE_PASSWORD_64_FLXOPENWA` from **Environment Variables**.
4. WordPress: **Flux Mail › Connections › Add › WhatsApp · OpenWA**: API address = the bridge domain,
   API key = that value, instance = any name (e.g. `main`). Save.
5. **Connect** and scan the QR (WhatsApp › Linked devices), or enter the number for a pairing code.

Plain Docker: put the `SERVICE_*` values in a `.env` next to the compose file (`openssl rand -hex 32`
each, `SERVICE_URL_BRIDGE_3000=https://wa2.example.com`), `docker compose up -d`, and publish port 3000
behind your own TLS proxy. `OPENWA_ENGINE=baileys` switches OpenWA from whatsapp-web.js (Chromium) to
Baileys (lighter, no browser).

## What works

| FluxWP feature | Evolution route | OpenWA |
| :-- | :-- | :-- |
| Instance create / connect / QR / pairing code / state / restart / logout / delete | `/instance/*` | sessions |
| Text with mentions, link preview, reply | `/message/sendText` | `messages/send-text` |
| Image, video, document, audio, voice note | `/message/sendMedia`, `sendWhatsAppAudio` | `send-image/video/document/audio` |
| Reaction, edit, delete for everyone | `sendReaction`, `/chat/updateMessage`, `deleteMessageForEveryone` | messages |
| Status (story) text and media | `/message/sendStatus` | status |
| Mark read, typing / recording | `/chat/markMessageAsRead`, `/chat/sendPresence` | chats |
| Number check, profile picture | `/chat/whatsappNumbers`, `fetchProfilePictureUrl` | contacts |
| Recent chat import, message history, media as base64 | `/chat/findChats`, `findMessages`, `getBase64FromMediaMessage` | chats, messages, media |
| Groups and group details | `/group/fetchAllGroups`, `findGroupInfos` | groups |
| Webhooks: `MESSAGES_UPSERT`, `SEND_MESSAGE`, `MESSAGES_UPDATE` (ack), `MESSAGES_DELETE`, `CONNECTION_UPDATE` (with `statusReason`), `QRCODE_UPDATED`, `LOGOUT_INSTANCE`, `REMOVE_INSTANCE`, `PRESENCE_UPDATE` | `/webhook/set` | OpenWA webhook to the bridge |

Incoming media up to 8 MB comes inside OpenWA's webhook; bigger files (up to `FLX_OPENWA_MAX_MEDIA_MB`,
default 16) are fetched by the bridge. Outgoing media: http(s) URL, data URL or base64.

## Not supported or limited

- `CONTACTS_UPSERT` / `CONTACTS_UPDATE` are accepted but never sent: OpenWA has no contact events.
  FluxWP reads names from the messages (`pushName`) anyway.
- `PRESENCE_UPDATE` needs the Baileys engine and a presence subscription; whatsapp-web.js rarely sends it.
- `fetchAllGroups` with participants asks OpenWA once per group: slow with hundreds of groups.
- Polls, buttons, lists, catalogues, calls, labels and Evolution's chatbot / Typebot / Chatwoot
  integrations are not available. Evolution v1 routes are not served.
- **Log the number out** logs the WhatsApp session out on OpenWA; the instance stays and Connect shows a new QR.

## Environment

| Variable | Service | Meaning |
| :-- | :-- | :-- |
| `FLX_OPENWA_KEY` (or `FLX_BRIDGE_KEY`) | bridge | Global API key WordPress uses (`apikey` header). Instance tokens also work for their own instance. |
| `OPENWA_URL`, `OPENWA_API_KEY` | bridge | OpenWA address and its `API_MASTER_KEY`. |
| `OPENWA_WEBHOOK_SECRET` | bridge | HMAC secret of OpenWA → bridge webhooks (`X-OpenWA-Signature`). |
| `FLX_OPENWA_SELF_URL` | bridge | Address OpenWA posts webhooks to (`http://bridge:3000`); its host must be in OpenWA's `SSRF_ALLOWED_HOSTS`. |
| `FLX_OPENWA_PUBLIC_URL` | bridge | Public address, shown on `/`. |
| `FLX_OPENWA_MAX_MEDIA_MB` | bridge | Largest media the bridge downloads for a webhook (16). |
| `API_MASTER_KEY`, `API_KEY_PEPPER` | openwa | OpenWA secrets (32+ characters in production). |

Health: `GET /healthz` (open). Bridge state per instance and webhook delivery: `GET /flxo/status` (key).

## Development

The bridge code is shared with the GOWA stack: see [`images/wa-bridge`](../wa-bridge/README.md).

Unofficial WhatsApp Web protocol: use a number you can afford to lose and avoid bulk messages.
