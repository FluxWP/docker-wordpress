# Flux QR Scan

A small HTTP service that reads QR codes from a video or photo. Flux Qurban uses it to find the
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
| `FLX_SCAN_KEY` | (empty) | Shared key, required. Use a long random value (`openssl rand -hex 24`). Without it `/scan` answers 401. |
| `PORT` | `3000` (`80` in Docker) | Port to listen on. |
| `FLX_SCAN_MAX_MB` | `100` | Largest file accepted. |
| `FLX_SCAN_SECONDS` | `40` | How much of a video is read. |
| `FLX_SCAN_FPS` | `2` | Frames read per second of video. |
| `FLX_SCAN_WIDTH` | `1280` | Frames are scaled down to this width. |
| `FLX_SCAN_PARALLEL` | `1` | Files processed at the same time; the rest wait. Keep `1` on shared hosting. |
| `FLX_SCAN_THREADS` | `1` | ffmpeg threads per step. Shared hosts limit threads per account; with ffmpeg's default (one per CPU) it writes no frames there ("received no packets"). |
| `FLX_SCAN_TIMEOUT` | `90` | Seconds before ffmpeg is stopped. |
| `FFMPEG_PATH` | ffmpeg-static | ffmpeg binary. The Docker image sets it to the system ffmpeg. |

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

Kurban settings > WhatsApp > **QR service**: the service address (`https://qr.example.org`) and the
same key. When the server has its own `ffmpeg` and `zbarimg`, those are used first and the service is
only the fallback.

## Test

```sh
npm install && npm test   # makes a short video with a QR code and reads it back
```
