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
WORKDIR /app
COPY validation/m2/a3/package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY validation/m2/a3/*.ts validation/m2/a3/tsconfig.json validation/m2/a3/manifest.json ./
RUN node_modules/.bin/tsc && npm test && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:22.24.0-bookworm-slim
WORKDIR /app
COPY --from=gateway /app/node_modules ./node_modules
COPY --from=gateway /app/dist ./dist
COPY validation/m2/a3/package.json validation/m2/a3/schema.sql validation/m2/a3/manifest.json validation/m2/a3/index.html validation/m2/a3/host.js validation/m2/a3/style.css ./
COPY --from=compiler /opt/atom/release.json ./
USER node
EXPOSE 10000
CMD ["node","dist/server.js"]
