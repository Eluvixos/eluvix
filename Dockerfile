# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS base

RUN apt-get update && apt-get install -y --no-install-recommends \
      openssl \
      ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g pnpm@11.24.0

WORKDIR /app

# Copy workspace manifests first for layer caching.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/eluvix-core/package.json ./packages/eluvix-core/package.json
COPY packages/plugin-sdk/package.json ./packages/plugin-sdk/package.json
COPY packages/client-sdk/package.json ./packages/client-sdk/package.json
COPY plugins/01-eluvixos-vigilante/package.json ./plugins/01-eluvixos-vigilante/package.json
COPY plugins/02-cluster-telemetry/package.json ./plugins/02-cluster-telemetry/package.json
COPY plugins/03-fitdjinn/package.json ./plugins/03-fitdjinn/package.json
COPY plugins/04-openproject/package.json ./plugins/04-openproject/package.json
COPY plugins/05-matrix/package.json ./plugins/05-matrix/package.json
COPY plugins/06-markdown-vault/package.json ./plugins/06-markdown-vault/package.json
COPY plugins/07-email-inbox/package.json ./plugins/07-email-inbox/package.json
COPY plugins/08-nonplayer/package.json ./plugins/08-nonplayer/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/watchtalk-protocol/package.json ./apps/watchtalk-protocol/package.json

RUN pnpm install --frozen-lockfile

# Copy full source and build all workspace packages, plugins, and apps.
COPY packages ./packages
COPY plugins ./plugins
COPY apps ./apps
COPY scripts ./scripts

RUN pnpm build

ENV NODE_ENV=production \
    ELUVIX_BIND_HOST=0.0.0.0 \
    ELUVIX_BRAIN_PORT=3590 \
    ELUVIX_REALTIME_PORT=3591 \
    ELUVIX_ENABLE_REALTIME=1 \
    ELUVIX_REQUIRE_WEBAUTHN=1 \
    XDG_DATA_HOME=/var/lib/eluvix-brain/data \
    XDG_CONFIG_HOME=/var/lib/eluvix-brain/config

RUN mkdir -p /var/lib/eluvix-brain/data /var/lib/eluvix-brain/config

EXPOSE 3590 3591

WORKDIR /app/apps/web

CMD ["node", "server.mjs"]
