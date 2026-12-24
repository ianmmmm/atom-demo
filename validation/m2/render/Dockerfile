FROM node:22-bookworm-slim
WORKDIR /opt/probe
COPY --chown=root:root split.mjs gateway.mjs app.js index.html ./
ENV PORT=10000
USER node
EXPOSE 10000
CMD ["node", "gateway.mjs"]
