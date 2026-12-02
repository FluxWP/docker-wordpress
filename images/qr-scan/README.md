# Flux Utilities

Small tools for WordPress sites on shared hosting (Hostinger and similar), behind one address and one
key. It grows as sites need more; today:

| Tool | Request | Used by |
| :-- | :-- | :-- |
| QR scan | `POST /scan` | Flux Qurban (partner videos) |
| HTML or SVG → PNG / JPEG / WebP | `POST /render/png` | Flux AI visuals and designs, Flux Chat tables (WhatsApp) |
| HTML → PDF | `POST /render/pdf` | Any plugin (`flxai_render_pdf()`) |

It was called Flux QR Scan; `/healthz` still answers `"service":"flux-qr-scan"` so existing sites keep
recognising it, and lists the tools in `features`.

## Render: HTML to image and PDF

No browser: [Takumi](https://takumi.kane.tw) lays the page out (block, inline text with Chromium's line
breaking, flex, grid, tables, floats, `<style>` and `style=""`, inline SVG) and draws it with a native
addon (images, ~20 ms for a 10-row table) or WebAssembly (vector PDF with selectable text, pages flow).
So it runs on Hostinger, where Chromium can't start.

```http
POST /render/png
Authorization: Bearer <FLX_SCAN_KEY>
Content-Type: application/json

{"html":"<h1>Merhaba</h1><p>…</p>","width":720,"height":0,"scale":2,"format":"png"}
```

The answer is the file itself (`Content-Type: image/png`, headers `X-Render-Ms`, `X-Render-Width`,
`X-Render-Scale`); an error is JSON `{"ok":false,"error":"render","message":"…"}`.

| Key | Default | Meaning |
| :-- | :-- | :-- |
| `html` | | A fragment or a whole document. Scripts are dropped (nothing runs). |
| `svg` | | Instead of `html` (PNG only): an SVG; its own width is the default width, background transparent. |
| `width` | `720` (SVG: its width) | Page width in CSS px, 16–4096. Text wraps at this width. |
| `height` | `0` | 0 = as tall as the content (up to 16384); otherwise a fixed height, overflow cut. |
| `scale` | `2` | Pixel density 0.5–4. The file is `width × scale` pixels wide; the layout stays at `width`. |
| `format` | `png` | `png`, `jpeg` or `webp` (`quality` 30–100, default 90). |
| `background`, `color` | `#ffffff`, `#111111` | Page background and text colour (base style, your CSS wins). |
| `css` | | Extra stylesheet text. |
| `lang` | `tr` | Language of the page (hyphenation, line breaking). |
| `files` | | `{"logo.png":"<base64>","brand.woff2":"<base64>"}`: images used by `src`/`url()` and extra fonts. Nothing is fetched from the network; `data:` URLs work. |

`POST /render/pdf` takes the same `html`, `css`, `files`, `lang`, and:

| Key | Default | Meaning |
| :-- | :-- | :-- |
| `size` | `a4` | `a3`, `a4`, `a5`, `b4`, `b5`, `letter`, `legal`, `ledger` or `{"width":…,"height":…}` in CSS px (96 dpi). |
| `landscape` | `false` | Turn the page. |
| `margin` | `auto` (≈ 1 cm) | px for all sides or `{"top":…,"right":…,"bottom":…,"left":…}`. |
| `header`, `footer` | | HTML repeated on every page; `<span class="pageNumber"></span>` / `<span class="totalPages"></span>` get the counters. |
| `viewport` | | `{"width":1123,"height":794}`: one page of exactly that size (certificate, prayer card) instead of flowing pages; no `height` = as tall as the content. |
| `title` | | PDF title. |

Fonts: Figtree (default, variable 300–900, italic), Caveat (handwriting) and Noto Naskh Arabic, with
Latin Extended (Turkish, Latvian …). `data-qr="text"` elements get a QR image (`data-qr-level`,
`data-qr-color`). Not supported, because no script runs: `data-fit` text shrinking, JavaScript charts
(send an SVG instead), web fonts or images from URLs (send them in `files`).

## QR scan

The QR scan reads QR codes from a video or photo. Flux Qurban uses it to find the
share record when a partner sends the Qurban video without typing the code: the QR on the prayer
PDF is read from the video frames.

WordPress sites built from the FluxWP Docker image don't need it, because that image ships
`ffmpeg` and `zbarimg` and the plugin uses them directly. Use this service for sites on shared
hosting (Hostinger and similar) where those tools can't be installed.

## API

| Request | Answer |
| :-- | :-- |
| `POST /scan` with `Authorization: Bearer <FLX_SCAN_KEY>`, `Content-Type: application/json`, body `{"url":"https://site/…","mime":"video/mp4"}` | The service downloads the file from the link and answers `{"ok":true,"codes":["#6201362"],"frames":12,"ms":1830}` |
| `POST /scan` with the key, body = the raw file, `Content-Type: video/*` or `image/*` | Same answer (fallback when the service can't reach the site) |
| `GET /` | Only a short note that this is an API (no status) |
| `GET /healthz` | `{"ok":true,"ready":true,"busy":0,"waiting":0,"parallel":1,"done":12,"failed":0,...}` (status for the WordPress settings screen; no key, no file data) |

### Reader settings per request

The caller can tune the reader for one request: `opts` in the JSON body, or the `X-Scan-Opts` header (JSON) when the raw file is sent. Missing keys use the environment defaults; values are clamped. The answer repeats the settings it used in `opts`, and `/healthz` shows the defaults in `defaults`. Flux Qurban sends the values from its settings screen and from the test window.

| Key | Default | Range / values | Effect |
| :-- | :-- | :-- | :-- |
| `fps` | `FLX_SCAN_FPS` (2) | 0.2–10 | Frames read per second of video. More finds a QR shown briefly, but is slower. |
| `seconds` | `FLX_SCAN_SECONDS` (40) | 1–600 | How much of the video is read. |
| `width` | `FLX_SCAN_WIDTH` (1280) | 240–3840 | Frames are scaled down to this width. Higher helps with a small or far QR. |
| `tryHarder` | `true` | bool | Slower, more thorough search. |
| `tryRotate` | `true` | bool | Also try 90°/180°/270°. |
| `tryInvert` | `true` | bool | Also try light-on-dark. |
| `tryDownscale` | `true` | bool | Also try smaller copies of large frames. |
| `binarizer` | `LocalAverage` | `LocalAverage`, `GlobalHistogram`, `FixedThreshold`, `BoolCast` | How the frame is turned black and white. `GlobalHistogram` can help with even, bright light. |
| `stopAtFirst` | `false` | bool | Stop at the first frame with a code (faster; misses a second PDF in the same video). |

Errors: `401` wrong key, `413` file too large, `415` not a video or image, `502` the link couldn't be downloaded, `422` file couldn't be read (the message then lists the size and the streams ffmpeg saw). Phone videos are tried three ways: plain frames, then with the edit list ignored and time stamps rebuilt, then key frames only.
Flux Qurban sends a one-time link that works for 10 minutes, so the site has no upload or memory limit to hit; the answer comes back on the same request.
Only the first 40 seconds of a video are read (2 frames per second). The file is kept in a private
temp folder during the request and removed afterwards; leftovers of a killed request are swept at start and every hour. Nothing is stored or logged (only a counter in memory for `/healthz`).

## Settings (environment)

| Variable | Default | Meaning |
| :-- | :-- | :-- |
| `FLX_SCAN_KEY` | (empty) | Shared key for every tool, required. Use a long random value (`openssl rand -hex 24`). Without it every tool answers 401. |
| `PORT` | `3000` (`80` in Docker) | Port to listen on. |
| `FLX_SCAN_MAX_MB` | `100` | Largest file accepted. |
| `FLX_SCAN_SECONDS` | `40` | How much of a video is read. |
| `FLX_SCAN_FPS` | `2` | Frames read per second of video. |
| `FLX_SCAN_WIDTH` | `1280` | Frames are scaled down to this width. |
| `FLX_SCAN_PARALLEL` | `1` | Files processed at the same time; the rest wait. Keep `1` on shared hosting. |
| `FLX_SCAN_THREADS` | `1` | ffmpeg threads per step. Shared hosts limit threads per account; with ffmpeg's default (one per CPU) it writes no frames there ("received no packets"). |
| `FLX_SCAN_TIMEOUT` | `90` | Seconds before ffmpeg is stopped. |
| `FFMPEG_PATH` | ffmpeg-static | ffmpeg binary. The Docker image sets it to the system ffmpeg. |
| `FLX_RENDER_PARALLEL` | `2` | Renders at the same time (their own queue: a video scan never holds up an image). |
| `FLX_RENDER_THREADS` | `2` | Render worker threads (`RAYON_NUM_THREADS`); keep it low on shared hosting. |
| `FLX_RENDER_TIMEOUT` | `30` | Seconds before a render gives up. |
| `FLX_RENDER_MAX_MB` | `25` | Largest render request (HTML + files as base64). |

## Run on Docker

```sh
cd images/qr-scan
FLX_SCAN_KEY=$(openssl rand -hex 24) docker compose up -d   # listens on :8090
```

The image is `ghcr.io/fluxwp/wordpress:qr-scan-node22` (amd64 + arm64, rebuilt daily). On Coolify,
add it as a Docker Compose app with this file and set `FLX_SCAN_KEY`, then give it a domain.

## Run on Hostinger (Node.js app)

1. hPanel > Websites > Add website > Node.js app, from GitHub: repository `FluxWP/docker-wordpress`,
   root directory `images/qr-scan`.
2. Node 22, install command `npm install` (it downloads ffmpeg through `ffmpeg-static`), start command
   `npm start` (entry `app.js`), no build command.
3. Environment variable `FLX_SCAN_KEY` = a long random value. Hostinger sets `PORT` itself.
4. Give it an address such as `qr.example.org` and open `https://qr.example.org/healthz`: it should
   show `"ready":true`.

Hostinger stops idle Node apps, so the first video after a quiet period waits a few seconds longer.

## Connect WordPress

Images and PDF: Flux AI & MCP › Settings › Visual renderer: choose **Flux Utilities**, enter the
address and the same key, and the default width / height / scale. Flux Chat's order tables and every
Flux AI visual then go through `/render/png`.

QR scan: Kurban settings > WhatsApp > **QR service**: the service address (`https://qr.example.org`) and the
same key. When the server has its own `ffmpeg` and `zbarimg`, those are used first and the service is
only the fallback.

## Test

```sh
npm install && npm test   # reads a QR from a short video; renders images and PDFs and checks their size
```
