# Flux OpenWA bridge (flx-openwa): Evolution API v2 compatible front for OpenWA
# (https://github.com/rmyndharis/OpenWA, MIT). No runtime dependencies; Node runs the TypeScript directly.
# Build from the repository root:
#   docker build -f images/openwa/Dockerfile .
ARG BASE=node:22-alpine
FROM ${BASE}

WORKDIR /app
COPY images/openwa/package.json /app/package.json
COPY images/openwa/src /app/src
RUN mkdir -p /data && chown node:node /data

ENV NODE_ENV=production \
    PORT=3000 \
    FLX_OPENWA_DATA_DIR=/data \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:3000/healthz || exit 1
CMD ["node", "--experimental-strip-types", "/app/src/index.ts"]

LABEL org.opencontainers.image.source="https://github.com/FluxWP/docker-wordpress" \
      org.opencontainers.image.description="Flux OpenWA bridge: Evolution API v2 compatible WhatsApp API in front of OpenWA" \
      org.opencontainers.image.licenses="MIT"
