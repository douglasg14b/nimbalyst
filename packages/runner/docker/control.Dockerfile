# Control server image. Build context: packages/runner
#   docker build -f docker/control.Dockerfile -t nimbalyst-control packages/runner
# Run with the config mounted and CONTROL_CONFIG pointing at it (default below),
# or set CONTROL_CONFIG="" and configure by env (src/control/envConfig.ts).
FROM node:24-bookworm-slim

# openssl: the entrypoint's self-signed certificate (CONTROL_TLS_SELF_SIGNED=1).
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    CONTROL_CONFIG=/etc/nimbalyst-control/config.json

# No lockfile ships in the build context, so `npm install`, not `npm ci`.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Copy only sources; the context has no .dockerignore.
COPY src ./src
COPY --chmod=755 docker/control-entrypoint.sh /usr/local/bin/control-entrypoint

# Persistent state (statePath / CONTROL_STATE_PATH); mount a volume here.
RUN mkdir -p /var/lib/nimbalyst-control && chown node:node /var/lib/nimbalyst-control
VOLUME /var/lib/nimbalyst-control

USER node
EXPOSE 8787
CMD ["control-entrypoint"]
