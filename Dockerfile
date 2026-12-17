# Build stage: compile web and server. python3/make/g++ are needed to build better-sqlite3.
FROM node:24.11.1-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm ci
COPY server/ ./server/
COPY web/ ./web/
RUN npm run build && npm prune --omit=dev

# Runtime stage: same base so the prebuilt native modules (better-sqlite3) match.
# No EXPOSE: compose uses network_mode: host, so ports are host ports.
FROM node:24.11.1-bookworm-slim
# poppler-utils: pdftotext/pdftoppm/pdfinfo for reading uploaded PDFs.
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*
# The docker CLI (static binary) lets the server start and drive desktop containers on the host.
COPY --from=docker:28.5.2-cli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/package.json ./web/package.json
COPY --from=build /app/web/dist ./web/dist
# No USER: compose runs as 1000:1000 (the image's node user).
ENV NODE_ENV=production HOME=/tmp
# /app/server so dist/index.js and the relative web/dist path resolve, and .env-style paths behave.
WORKDIR /app/server
CMD ["node", "dist/index.js"]
