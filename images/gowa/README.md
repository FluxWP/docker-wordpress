# GOWA stack

A WhatsApp provider for FluxWP next to Evolution API, Flux WPAPI and OpenWA. It runs
[GOWA](https://github.com/aldinokemal/go-whatsapp-web-multidevice) (go-whatsapp-web-multidevice, MIT,
whatsmeow: no browser, no license key) and the shared Flux WhatsApp bridge ([`../wa-bridge`](../wa-bridge))
in front of it, which speaks the Evolution API v2 subset FluxWP uses. WordPress sees it as the connection
type **WhatsApp · GOWA** (Flux Mail 1.28.0, Flux Chat 1.77.0) and treats it like Evolution.

```
WordPress ──Evolution v2──▶ bridge :3000 ──REST + basic auth──▶ GOWA :3000 ──▶ WhatsApp (whatsmeow)
WordPress ◀──Evolution webhooks── bridge ◀──device webhook (X-Hub-Signature-256)── GOWA
```

- Images: `ghcr.io/aldinokemal/go-whatsapp-web-multidevice:v9.11.0` and `ghcr.io/fluxwp/wordpress:wa-bridge-node22`.
- One Evolution instance = one GOWA device with the same id. The bridge creates the device and points its
  webhook at itself; several numbers run in one GOWA.
- Data: GOWA keeps the login and chat history in SQLite (`gowa-storages`) and received media in `gowa-statics`;
  the bridge keeps instance names, tokens and the WordPress webhook in `bridge-data/config.json`.

## Setup (Coolify)

1. **Projects › Add Resource › Docker Compose Empty**, paste [`docker-compose.yaml`](docker-compose.yaml), Save.
2. Deploy. Coolify gives the `bridge` service a domain (`SERVICE_URL_BRIDGE_3000`); change it under the
   service's Domains if you want your own.
3. Copy `SERVICE_PASSWORD_64_FLXGOWA` from **Environment Variables**.
4. WordPress: **Flux Mail › Connections › Add › WhatsApp · GOWA**: API address = the bridge domain,
   API key = that value, instance = any name (e.g. `main`). Save.
5. **Connect** and scan the QR (WhatsApp › Linked devices), or enter the number for a pairing code. The
   phone shows the device as `FluxWP` (`GOWA_DEVICE_NAME`).

## What works

Everything listed for OpenWA in [`../openwa/README.md`](../openwa/README.md#what-works) (instances, QR and
pairing code, text with mentions and replies, image / video / audio / voice / document, reaction, edit,
delete for everyone, status, read, typing, number check, profile picture, chat and history import, media
as base64, groups, Evolution webhooks), plus:

- **Groups in one call**: `fetchAllGroups` gets every group with its members from GOWA at once.
- **Presence**: typing / recording of contacts (`chat_presence`) and online / last seen of subscribed
  contacts arrive as `PRESENCE_UPDATE`.
- **Contacts and locations** in incoming messages (single and multiple contacts, live location).
- Logout, temporary ban and "cannot start new chats" from WhatsApp show as the instance's disconnection reason; a logout also sends `LOGOUT_INSTANCE` and `CONNECTION_UPDATE` with `statusReason` 401 (ban: 403).

Incoming media: GOWA saves it and the bridge puts it in the webhook as base64 (up to 16 MB).
Outgoing media: an http(s) URL GOWA can reach on the internet, a data URL or base64. Documents given as a URL
are fetched by the bridge so the file keeps its name.

## Not supported or limited

- `CONTACTS_UPSERT` / `CONTACTS_UPDATE` are accepted but never sent: GOWA has no contact events. FluxWP reads
  names from the messages (`pushName`).
- GOWA sends no webhook when a QR is scanned; the bridge checks the device every 3 seconds for 3 minutes after
  Connect, and FluxWP's own state polling covers the rest.
- Messages sent through the API are not reported back by GOWA, so `SEND_MESSAGE` comes from the bridge right
  after a successful send (messages typed on the phone still arrive as `MESSAGES_UPSERT` with `fromMe`).
- "Recording…" shows as "typing…" (GOWA has one composing state). The unread count of chats is not available (0).
- Polls are received; sending polls, buttons and lists, and Evolution's chatbot / Typebot / Chatwoot
  integrations are not available. Evolution v1 routes are not served.
- Chat history import returns what GOWA has stored since pairing (text and media types; media is fetched on
  request with `getBase64FromMediaMessage`).

## Environment

| Variable | Service | Meaning |
| :-- | :-- | :-- |
| `FLX_BRIDGE_BACKEND=gowa` | bridge | Selects the GOWA backend. |
| `FLX_BRIDGE_KEY` | bridge | Global API key WordPress uses (`apikey` header). Instance tokens also work for their own instance. |
| `GOWA_URL`, `GOWA_BASIC_AUTH` | bridge | GOWA address and its basic auth (`user:password`, same as `APP_BASIC_AUTH`). |
| `GOWA_WEBHOOK_SECRET` | bridge | HMAC secret of GOWA → bridge webhooks; also set as each device's webhook secret. |
| `FLX_BRIDGE_SELF_URL` | bridge | Address GOWA posts webhooks to (`http://bridge:3000`). |
| `FLX_BRIDGE_PUBLIC_URL` | bridge | Public address, shown on `/`. |
| `FLX_BRIDGE_MAX_MEDIA_MB` | bridge | Largest media the bridge downloads (64; webhooks carry up to 16). |
| `APP_BASIC_AUTH`, `WHATSAPP_WEBHOOK_SECRET` | gowa | GOWA secrets. |
| `GOWA_DEVICE_NAME` | gowa | Name of the linked device on the phone (FluxWP). |

Health: `GET /healthz` (open). Bridge state per instance and webhook delivery: `GET /flxb/status` (key).

Unofficial WhatsApp Web protocol: use a number you can afford to lose and avoid bulk messages.
