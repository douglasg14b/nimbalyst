# Session host: one per session, started by the runner daemon with the runtime
# chosen by ISOLATION (a Kata microVM in production). It runs its own dockerd,
# and the session's dev container lives inside it. It carries git and the
# devcontainer CLI for the clone and `devcontainer up`, e2fsprogs and util-linux
# to format and loop-mount the session's disks, the setup script the daemon
# runs (nim-session-setup), and the glibc Claude Code binary and the (static)
# GitHub CLI that are bind-mounted into the dev container, so each is stored
# once per runner, never once per session.
#
# The runner image ships this file, session-host-entrypoint.sh,
# nim-session-setup.mjs and the `claude` and `gh` binaries in /opt/session-host;
# the daemon builds the image from there on first use (tag
# nim-session-host:<hash of the directory>).
FROM docker:dind
RUN apk add --no-cache nodejs npm git ca-certificates e2fsprogs util-linux \
 && npm install -g @devcontainers/cli \
 && devcontainer --version
COPY claude /opt/claude/claude
COPY gh /opt/gh/gh
COPY session-host-entrypoint.sh /usr/local/bin/session-host-entrypoint.sh
COPY nim-session-setup.mjs /usr/local/lib/nimbalyst/nim-session-setup.mjs
RUN chmod 0755 /opt/claude/claude /opt/gh/gh \
 && sed -i 's/\r$//' /usr/local/bin/session-host-entrypoint.sh /usr/local/lib/nimbalyst/nim-session-setup.mjs \
 && chmod 0755 /usr/local/bin/session-host-entrypoint.sh /usr/local/lib/nimbalyst/nim-session-setup.mjs \
 && ln -s /usr/local/lib/nimbalyst/nim-session-setup.mjs /usr/local/bin/nim-session-setup
ENTRYPOINT ["session-host-entrypoint.sh"]
