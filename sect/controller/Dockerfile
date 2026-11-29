# SecT Controller (Next.js + integrated WebSocket control plane).
# Builds the optimized production bundle (`next build`) and the custom server
# (`tsc -p tsconfig.server.json` -> dist/), then serves both with NODE_ENV=production
# so pages are pre-compiled instead of compiled on demand.
# MongoDB must be reachable at startup (MONGO_URI env, replica set required).
FROM node:20-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
ENV NODE_ENV=production
EXPOSE 3000 3001
CMD ["node", "dist/server.js"]
