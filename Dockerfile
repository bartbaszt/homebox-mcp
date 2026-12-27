# syntax=docker/dockerfile:1.7

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM base AS runtime
ARG APP_VERSION=0.0.0-dev

LABEL org.opencontainers.image.title="homebox-mcp" \
      org.opencontainers.image.description="Remote HTTP/HTTPS MCP server for one Homebox instance, many collections and users." \
      org.opencontainers.image.source="https://github.com/bartbaszt/homebox-mcp" \
      org.opencontainers.image.url="https://github.com/bartbaszt/homebox-mcp" \
      org.opencontainers.image.licenses="AGPL-3.0-or-later" \
      org.opencontainers.image.version="${APP_VERSION}"

ENV APP_VERSION=${APP_VERSION} \
    NODE_ENV=production \
    HOMEBOX_MCP_HOST=0.0.0.0 \
    HOMEBOX_MCP_PORT=3000 \
    HOMEBOX_MCP_PATH=/mcp \
    HOMEBOX_MCP_DATA_DIR=/data

COPY package.json package-lock.json ./
# Take Alpine fixes that the base image does not ship yet. Drop npm after the install:
# the server never runs it, and its bundled packages carry their own vulnerabilities.
RUN apk upgrade --no-cache \
  && mkdir -p /data && chown node:node /data \
  && npm ci --omit=dev && npm cache clean --force \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY --from=build /app/dist ./dist

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.HOMEBOX_MCP_PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/index.js"]
