# Simulated runner (container host) for local testing: a privileged docker:dind
# that runs its own Docker engine plus the runner daemon. Each session gets a
# session host on this engine (README "Isolation"), and the dev container nests
# inside that. Build context: packages/runner.
#
#   docker build -f docker/runner.Dockerfile -t nim-runner .
#   docker run -d --privileged -e CONTROL_URL=ws://host.docker.internal:8787 -e RUNNER_TOKEN=... nim-runner
#
# The session host image is not built here: this image carries its build
# context in /opt/session-host, and the daemon builds it on the runner's engine on
# first use (tag nim-session-host:<hash of that directory>).

ARG CLAUDE_SDK_VERSION=0.3.329

# The glibc linux-x64 Claude Code binary. It goes into the session host image
# and from there into the (Debian) dev containers; it never runs on this Alpine runner.
FROM node:24-alpine AS claude
ARG CLAUDE_SDK_VERSION
WORKDIR /pack
RUN npm pack "@anthropic-ai/claude-agent-sdk-linux-x64@${CLAUDE_SDK_VERSION}" \
 && tar -xzf anthropic-ai-claude-agent-sdk-linux-x64-*.tgz \
 && test -f package/claude \
 && chmod 0755 package/claude

FROM node:24-alpine AS node

FROM docker:dind
# Node 24 (musl build, matching the Alpine base) and npm, for the daemon.
# xfsprogs: the reflink disk store (a loop-mounted XFS file, see runner-entrypoint.sh);
# e2fsprogs(-extra): dumpe2fs and filefrag on session disks; util-linux: losetup -a with inodes.
RUN apk add --no-cache libstdc++ libgcc ca-certificates xfsprogs e2fsprogs e2fsprogs-extra util-linux coreutils
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version && npm --version

WORKDIR /opt/runner
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src

# Build context for the session host image.
COPY --from=claude /pack/package/claude /opt/session-host/claude
COPY docker/session-host.Dockerfile docker/session-host-entrypoint.sh docker/nim-session-setup.mjs /opt/session-host/
ENV SESSION_HOST_CONTEXT=/opt/session-host

COPY docker/runner-entrypoint.sh /usr/local/bin/runner-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/runner-entrypoint.sh && chmod 0755 /usr/local/bin/runner-entrypoint.sh

ENTRYPOINT ["runner-entrypoint.sh"]
