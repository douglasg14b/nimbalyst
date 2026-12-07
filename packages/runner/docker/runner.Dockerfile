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
# The GitHub CLI pin from versions.env (GH_VERSION, GH_SHA256); keep them in step.
ARG GH_VERSION=2.106.0
ARG GH_SHA256=a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033

# The glibc linux-x64 Claude Code binary. It goes into the session host image
# and from there into the (Debian) dev containers; it never runs on this Alpine runner.
FROM node:24-alpine AS claude
ARG CLAUDE_SDK_VERSION
WORKDIR /pack
RUN npm pack "@anthropic-ai/claude-agent-sdk-linux-x64@${CLAUDE_SDK_VERSION}" \
 && tar -xzf anthropic-ai-claude-agent-sdk-linux-x64-*.tgz \
 && test -f package/claude \
 && chmod 0755 package/claude

# The GitHub CLI (a static binary), verified against its pinned sha256 like the
# installer does. It takes the same path as the Claude binary: session host image,
# then a mount in every dev container.
FROM alpine:3 AS gh
ARG GH_VERSION
ARG GH_SHA256
WORKDIR /pack
RUN wget -q -O gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
 && echo "${GH_SHA256}  gh.tar.gz" | sha256sum -c - \
 && tar -xzf gh.tar.gz \
 && install -m 0755 "gh_${GH_VERSION}_linux_amd64/bin/gh" /pack/gh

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
COPY --from=gh /pack/gh /opt/session-host/gh
COPY docker/session-host.Dockerfile docker/session-host-entrypoint.sh docker/nim-session-setup.mjs /opt/session-host/
ENV SESSION_HOST_CONTEXT=/opt/session-host

COPY docker/runner-entrypoint.sh /usr/local/bin/runner-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/runner-entrypoint.sh && chmod 0755 /usr/local/bin/runner-entrypoint.sh

ENTRYPOINT ["runner-entrypoint.sh"]
