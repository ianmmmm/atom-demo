FROM node:22.24.0-bookworm-slim
WORKDIR /opt/atom
RUN apt-get update && apt-get install -y --no-install-recommends util-linux && rm -rf /var/lib/apt/lists/* && test -x /usr/bin/unshare
COPY package.json package-lock.json ./
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund
COPY server/ server/
COPY validation/ validation/
RUN node_modules/.bin/tsc --target es2023 --module nodenext --strict --noUncheckedIndexedAccess --skipLibCheck --rewriteRelativeImportExtensions --rootDir . --outDir build validation/m2/b2c/dynamic.ts && mkdir jobs && chown node:node jobs
USER node
ENV PORT=10000
EXPOSE 10000
CMD ["node","build/validation/m2/b2c/dynamic.js"]
