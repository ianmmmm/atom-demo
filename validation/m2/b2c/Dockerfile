FROM node:22.24.0-bookworm-slim AS compiler
WORKDIR /opt/atom
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY server/ server/
COPY validation/ validation/
RUN node_modules/.bin/tsc --target es2023 --module nodenext --strict --noUncheckedIndexedAccess --skipLibCheck --rewriteRelativeImportExtensions --rootDir . --outDir build validation/m2/b2c/service.ts && mkdir jobs releases && chown node:node jobs releases
USER node
RUN node --import tsx validation/m2/b2c/pack.ts

FROM node:22.24.0-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/* && test -x /usr/bin/unshare
COPY --from=compiler /opt/atom/build/ ./
COPY --from=compiler /opt/atom/releases/ releases/
COPY server/execution/direct/worker.mjs server/execution/direct/
COPY package.json validation/m2/b2c/*.css validation/m2/b2c/host.js validation/m2/b2c/index.html ./
USER node
ENV PORT=10000
EXPOSE 10000
CMD ["node","validation/m2/b2c/service.js"]
