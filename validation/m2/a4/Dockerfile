FROM node:22.24.0-bookworm-slim AS compiler
WORKDIR /opt/atom
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY validation/m2/a1/ validation/m2/a1/
COPY validation/m2/a2/entry.tsx.in validation/m2/a2/builder.mjs validation/m2/a2/
COPY validation/m2/a3/manifest.json validation/m2/a3/pack.mjs validation/m2/a3/
ENV NODE_ENV=production
RUN cp -r validation/m2/a1 job && cp validation/m2/a2/entry.tsx.in job/entry.tsx && \
    cd job && echo '{"compilerOptions":{"target":"ES2023","jsx":"react-jsx","module":"ESNext","moduleResolution":"Bundler","strict":true,"skipLibCheck":true,"types":[],"allowImportingTsExtensions":true,"noEmit":true}}' > tsconfig.json && \
    ../node_modules/.bin/tsc && node ../validation/m2/a2/builder.mjs && cd .. && node validation/m2/a3/pack.mjs

FROM node:22.24.0-bookworm-slim AS gateway
WORKDIR /app/validation/m2/a4
COPY validation/m2/a4/package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY package.json /app/
COPY server/execution/preview.ts /app/server/execution/
COPY tests/preview-gate.test.ts /app/tests/
COPY validation/m2/a3/worker.ts validation/m2/a3/protocol.ts validation/m2/a3/tsconfig.json ../a3/
COPY validation/m2/a4/*.ts validation/m2/a4/tsconfig.json ./
RUN node_modules/.bin/tsc && npm test && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22.24.0-bookworm-slim
WORKDIR /app
COPY --from=gateway /app/validation/m2/a4/node_modules ./node_modules
COPY --from=gateway /app/validation/m2/a4/dist ./dist
COPY validation/m2/a4/package.json validation/m2/a4/schema.sql validation/m2/a3/manifest.json ./
COPY --from=compiler /opt/atom/release.json ./
USER node
EXPOSE 10000
CMD ["node","dist/validation/m2/a4/service.js"]
