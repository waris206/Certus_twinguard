# Smart Home Digital Twin: web app + REST/WebSocket/MQTT server in one small image.
# Multi-arch friendly (linux/arm64 for a Raspberry Pi 4/5, linux/amd64 for a PC).
#
#   docker build -t sect-twin3d .
#   docker run --rm -p 8090:8090 -v twin-data:/data -e TWIN_ADMIN_TOKEN=... -e TWIN_INGEST_TOKEN=... sect-twin3d
#
# The 3D scene is rendered by the VIEWER's browser. This container only serves the files and
# relays JSON, so it needs no GPU and stays small (about 50 MB of RAM measured with 10 viewers).

# --- 1. build the web bundle (React / Three.js / Vite are build-time only) ----------------
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# --- 2. production dependencies only (ws, mqtt): a few MB instead of hundreds -------------
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# --- 3. runtime ----------------------------------------------------------------------------
FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=8090 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    DIST_DIR=/app/dist
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY shared ./shared
COPY --from=build /app/dist ./dist

# The registry (which sensors exist, where they are mounted) lives here: mount a volume.
RUN mkdir -p /data && chown node:node /data
VOLUME /data

USER node
EXPOSE 8090

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8090)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
