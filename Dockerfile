FROM node:24-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/Lotargo/tunnel-publish" \
      org.opencontainers.image.title="Tunnel Publish" \
      org.opencontainers.image.description="Publish local Docker Compose apps over OpenTunnel" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
WORKDIR /app
COPY package.json package-lock.json LICENSE ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && mkdir -p /state /run/tunnel-publish /config \
    && chown node:node /state /run/tunnel-publish \
    && chmod 0700 /state /run/tunnel-publish
COPY src/ ./src/
RUN chmod 0755 /app/src/cli.mjs \
    && ln -s /app/src/cli.mjs /usr/local/bin/tunnel-publish
USER node
ENV NODE_ENV=production
ENTRYPOINT ["tunnel-publish"]
CMD ["run", "--config", "/config/publish.yaml"]
