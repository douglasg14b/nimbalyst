# Runner (container host) for the local simulation and the local runner: a privileged
# docker:dind that runs its own Docker engine plus the runner daemon. Each session gets
# a session host on this engine (README "Isolation"), and the dev container nests
# inside that. Build context: packages/runner.
#
#   node ../runner-host/build.mjs
#   docker build -f docker/runner.Dockerfile -t nim-runner .
#   docker run -d --privileged -e CONTROL_URL=ws://host.docker.internal:8787 -e RUNNER_TOKEN=... nim-runner
#
# Multi-arch (linux/amd64, linux/arm64): `docker buildx build --platform ...` sets
# TARGETARCH, which picks the Claude Code and GitHub CLI builds. A build without it
# (the legacy builder) is amd64. The release workflow publishes both.
#
# The session host image is not built here: this image carries its build
# context in /opt/session-host, and the daemon builds it on the runner's engine on
# first use (tag nim-session-host:<hash of that directory>).

# Like the CLAUDE_SDK_VERSION of versions.env.
ARG CLAUDE_SDK_VERSION=0.3.354
# The GitHub CLI pin from versions.env (GH_VERSION, GH_SHA256, GH_SHA256_ARM64); keep them in step.
ARG GH_VERSION=2.106.0
ARG GH_SHA256=a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033
ARG GH_SHA256_ARM64=5e8a0c51e1a8345f36bd0b8bb88604b6a5388df16f3ab3e3b9b6d794fa223a67

# The glibc linux-x64 or linux-arm64 Claude Code binary. It goes into the session host
# image and from there into the (Debian) dev containers; it never runs on this Alpine runner.
# TARGETARCH has no default here: BuildKit would not override one.
# The download stages (claude, gh, deps) run on the build machine's own platform and only
# fetch files for TARGETARCH: nothing in them has to run as the target. Under QEMU (the
# release's arm64 build) Node crashed with an illegal instruction in `npm pack`.
FROM --platform=$BUILDPLATFORM node:24-alpine AS claude
ARG CLAUDE_SDK_VERSION
ARG TARGETARCH
WORKDIR /pack
RUN case "${TARGETARCH:-amd64}" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo "unsupported TARGETARCH ${TARGETARCH}" >&2; exit 1 ;; esac \
 && npm pack "@anthropic-ai/claude-agent-sdk-linux-${arch}@${CLAUDE_SDK_VERSION}" \
 && tar -xzf anthropic-ai-claude-agent-sdk-linux-${arch}-*.tgz \
 && test -f package/claude \
 && chmod 0755 package/claude

# The GitHub CLI (a static binary), verified against its pinned sha256 like the
# installer does. It takes the same path as the Claude binary: session host image,
# then a mount in every dev container.
FROM --platform=$BUILDPLATFORM alpine:3 AS gh
ARG GH_VERSION
ARG GH_SHA256
ARG GH_SHA256_ARM64
ARG TARGETARCH
WORKDIR /pack
RUN arch="${TARGETARCH:-amd64}" \
 && case "$arch" in amd64) sha="${GH_SHA256}" ;; arm64) sha="${GH_SHA256_ARM64}" ;; *) echo "unsupported TARGETARCH ${arch}" >&2; exit 1 ;; esac \
 && wget -q -O gh.tar.gz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz" \
 && echo "${sha}  gh.tar.gz" | sha256sum -c - \
 && tar -xzf gh.tar.gz \
 && install -m 0755 "gh_${GH_VERSION}_linux_${arch}/bin/gh" /pack/gh

# The daemon's dependencies (ws, plain JavaScript, no install scripts), so the same files serve both architectures.
FROM --platform=$BUILDPLATFORM node:24-alpine AS deps
WORKDIR /opt/runner
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

FROM node:24-alpine AS node

FROM docker:dind
# Node 24 (musl build, matching the Alpine base) and npm, for the daemon.
# xfsprogs(-extra): the reflink disk store (a loop-mounted XFS file, grown with xfs_growfs, see runner-entrypoint.sh);
# e2fsprogs(-extra): dumpe2fs and filefrag on session disks; util-linux: losetup -a with inodes.
RUN apk add --no-cache libstdc++ libgcc ca-certificates xfsprogs xfsprogs-extra e2fsprogs e2fsprogs-extra util-linux coreutils
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node --version && npm --version

WORKDIR /opt/runner
COPY package.json ./
COPY --from=deps /opt/runner/node_modules ./node_modules
COPY src ./src
# The turn host, bundled beforehand: node packages/runner-host/build.mjs (sim/up.mjs does it).
COPY dist/host.mjs ./dist/host.mjs

# Build context for the session host image.
COPY --from=claude /pack/package/claude /opt/session-host/claude
COPY --from=gh /pack/gh /opt/session-host/gh
COPY docker/session-host.Dockerfile docker/session-host-entrypoint.sh docker/nim-session-setup.mjs docker/nim-browser.sh /opt/session-host/
ENV SESSION_HOST_CONTEXT=/opt/session-host

COPY docker/runner-entrypoint.sh /usr/local/bin/runner-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/runner-entrypoint.sh && chmod 0755 /usr/local/bin/runner-entrypoint.sh

ENTRYPOINT ["runner-entrypoint.sh"]
