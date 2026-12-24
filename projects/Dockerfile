FROM node:22.24.0-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY projects/package*.json ./projects/
RUN npm ci --ignore-scripts --no-audit --no-fund && npm ci --prefix projects --ignore-scripts --no-audit --no-fund
COPY server/ server/
COPY shared/ shared/
COPY web/ web/
COPY projects/ projects/
COPY validation/m2/a1/ validation/m2/a1/
COPY validation/m2/b2c/ validation/m2/b2c/
RUN node_modules/.bin/vite build --config projects/vite.config.ts && \
    npm run build:b1:server && \
    cp -r node_modules/typescript /tmp/typescript && \
    npm prune --omit=dev --ignore-scripts --no-audit --no-fund && \
    npm prune --prefix projects --omit=dev --ignore-scripts --no-audit --no-fund
FROM node:22.24.0-bookworm-slim
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /tmp/typescript ./node_modules/typescript
COPY --from=builder /app/build/b1-runtime/ ./
COPY --from=builder /app/projects/node_modules ./projects/node_modules
COPY --from=builder /app/projects/dist ./projects/dist
COPY package.json ./
COPY projects/package.json projects/*.sql ./projects/
COPY validation/m2/a1/ validation/m2/a1/
USER node
EXPOSE 10000
CMD ["node","projects/main.js"]
