FROM node:22.24.0-bookworm-slim
WORKDIR /opt/check
RUN apt-get update && apt-get install -y --no-install-recommends util-linux mount && \
    rm -rf /var/lib/apt/lists/* && test -x /usr/bin/unshare && test -x /usr/bin/mount
COPY probe.mts http.mts ./
USER node
ENV PORT=10000
EXPOSE 10000
CMD ["node","--experimental-strip-types","http.mts"]
