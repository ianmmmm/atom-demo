FROM node:22-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
WORKDIR /opt/atom
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-fund --no-audit && \
    node node_modules/playwright-core/cli.js install --with-deps --only-shell chromium && \
    rm -rf /var/lib/apt/lists/* && chmod -R a+rX /opt/browsers
COPY server/agent/guard.ts server/agent/
COPY server/execution/ server/execution/
COPY tests/execution-fixture.ts tests/
COPY tsconfig.json ./
COPY validation/m2/a1/ validation/m2/a1/
COPY validation/m2/a2/ validation/m2/a2/
RUN node node_modules/typescript/bin/tsc -p validation/m2/a2 && \
    mkdir -p build/a2/validation/m2/a1 && cp -R validation/m2/a1/. build/a2/validation/m2/a1/ && \
    mkdir jobs && chown node:node jobs
USER node
ENV NODE_ENV=production PORT=10000
EXPOSE 10000
CMD ["node","build/a2/validation/m2/a2/service.js"]
