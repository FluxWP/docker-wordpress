# Flux Utilities image (formerly Flux QR Scan): QR codes from a video or photo (ffmpeg + ZXing),
# HTML/SVG to PNG and HTML to PDF (Takumi, no browser).
# Build from the repository root:
#   docker build -f images/qr-scan/Dockerfile .
ARG BASE=node:22-alpine
FROM ${BASE}

# ffmpeg from Alpine instead of the ffmpeg-static download (smaller, gets security updates).
RUN apk add --no-cache ffmpeg

WORKDIR /app
COPY images/qr-scan/package.json images/qr-scan/package-lock.json /app/
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY images/qr-scan/server.mjs images/qr-scan/render.mjs images/qr-scan/app.js /app/

ENV NODE_ENV=production \
    PORT=80 \
    FFMPEG_PATH=/usr/bin/ffmpeg
USER node
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1/healthz || exit 1
CMD ["node", "/app/app.js"]

LABEL org.opencontainers.image.source="https://github.com/FluxWP/docker-wordpress" \
      org.opencontainers.image.description="Flux Utilities: QR codes from a video or photo, HTML to PNG and PDF" \
      org.opencontainers.image.licenses="MIT"
