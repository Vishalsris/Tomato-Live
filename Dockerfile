FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.server.json ./
COPY vite.config.ts ./
COPY src ./src
COPY web ./web
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    RUN_WORKER=true

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY src/db/schema.sql ./dist/db/schema.sql

# Render injects PORT at runtime; server listens on 0.0.0.0:$PORT
EXPOSE 3000

CMD ["sh", "-c", "node dist/db/migrate.js && if [ -n \"$DEMO_PASSWORD\" ]; then node dist/db/seed.js; else echo 'DEMO_PASSWORD not set; skipping demo seed'; fi && exec node dist/server.js"]
