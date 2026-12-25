# =============================================================================
# Hermes Agent on Cloudflare Sandbox (V9 — hermes-flare install/profile split)
# =============================================================================
# Base: cloudflare/sandbox:0.12.14-python (matches @cloudflare/sandbox version), pinned by digest so a
# local image with the same tag can't quietly become the base of a production build.
# Serves the Hermes webapp on its default port, 9120, once the Worker has hydrated the home. Browsers
# use 443 at Cloudflare; only the Worker can reach this port.
#
# LAYOUT (install vs. user-state separated so snapshots stay small):
#   /opt/hermes-install           code + venv + Node bundle + managed uv (~1.5-2 GB)
#   /opt/uv                       uv-managed CPython
#   /home/hermes/.hermes          runtime user data (HERMES_HOME; ships EMPTY)
#   /home/hermes/.local/bin/hermes  tiny `hermes` wrapper (points at /opt) = SENTINEL
#
# Snapshots come from a staged copy of .hermes (container/af_state.py), minus
# caches, logs and secrets. The container ends as root so the SDK can run mksquashfs.
#
# STAGES: `install` holds everything that needs the network, and any build CA. The
# final image takes only files from it, in several layers: a chown after installing
# would rewrite all of it as one 4 GB layer, too big for a registry push to finish
# and slow to pull on every cold start.
# =============================================================================

ARG AF_BASE_IMAGE=docker.io/cloudflare/sandbox:0.12.14-python@sha256:226351e2bbb2ab1f97f921e3e5930d7eb908a8f79865aa04b9a41553b2260230
FROM ${AF_BASE_IMAGE} AS system

USER root

# Without pipefail a failed `curl | bash` builds an image with no Hermes in it.
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# --- System tools ---
# build-essential is required by install.sh's node-pty native build.
# squashfs-tools: createBackup/restoreBackup run mksquashfs/unsquashfs in-container.
# openssh-client: for an agent's outbound git over SSH. There's no SSH server in this image.
# AF_APT_MIRROR (optional): another Ubuntu mirror for this one step, for when archive.ubuntu.com can't be
# reached from the build host, e.g. http://mirrors.edge.kernel.org/ubuntu. apt checks Ubuntu's signatures
# whichever server answers, and the image keeps the stock sources.list.
# There is no browser in this image: with a dev sandbox bound, the browser is in the sandbox image, next to
# the terminal's files (cf-dev-sandbox/Dockerfile).
ARG AF_APT_MIRROR=
RUN cp /etc/apt/sources.list /tmp/sources.list.stock \
    && if [ -n "$AF_APT_MIRROR" ]; then \
         sed -i -E "s#http://(archive|security)\.ubuntu\.com/ubuntu/?#${AF_APT_MIRROR%/}/#g" /etc/apt/sources.list; \
       fi \
    && apt-get -o Acquire::Retries=3 update \
    && apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
         curl ca-certificates git squashfs-tools build-essential openssh-client \
    && mv /tmp/sources.list.stock /etc/apt/sources.list \
    && rm -rf /var/lib/apt/lists/*

# --- hermes user (install + runtime data owner) ---
RUN useradd --create-home --shell /bin/bash --uid 1000 hermes

# Runtime data dir. SHIPS EMPTY — snapshot tree must not carry build-time state
# (a baked config.yaml makes a failed restore look like a healthy boot).
ENV HERMES_HOME=/home/hermes/.hermes
ENV UV_NO_CONFIG=1

# Install to /opt/hermes-install (OUTSIDE the snapshot tree) as the hermes user:
# install.sh resolves INSTALL_DIR=$HERMES_HOME/hermes-agent, the Node bundle lands
# at $HERMES_HOME/node, managed uv at $HERMES_HOME/bin/uv, and the `hermes` wrapper
# in $HOME/.local/bin — so everything heavy lives under /opt and only the tiny
# wrapper sits in /home/hermes. UV_PYTHON_INSTALL_DIR/BIN_DIR keep uv's CPython in
# /opt too.
RUN mkdir -p /opt/hermes-install /opt/uv /home/hermes/.hermes \
    && chown -R hermes:hermes /opt/hermes-install /opt/uv /home/hermes

FROM system AS install
COPY --chmod=644 container/build-ca-env.sh /usr/local/lib/af-build-ca-env
USER hermes
WORKDIR /home/hermes
ENV HOME=/home/hermes
# Tested Hermes commit (v1.0.8). The webapp and its auth internals move fast, so bump this
# deliberately and re-run tests/container/run.sh.
ARG HERMES_COMMIT=a6a705983d77be85fa50121eb5f7768f4f6c321d
ARG HERMES_INSTALL_SHA256=4ce214a9ab9b862c1c950f2fa7fc5cb7d8da4e62fae82e3f775e82ce8ed0265c
RUN --mount=type=secret,id=build_ca,uid=1000,required=false \
    . /usr/local/lib/af-build-ca-env \
    && curl -fsSL "https://raw.githubusercontent.com/NousResearch/hermes-agent/${HERMES_COMMIT}/scripts/install.sh" -o /tmp/hermes-install.sh \
    && ( trap 'rm -f /tmp/hermes-install.sh' EXIT \
         && printf '%s  /tmp/hermes-install.sh\n' "$HERMES_INSTALL_SHA256" | sha256sum -c - \
         && UV_PYTHON_INSTALL_DIR=/opt/uv/python \
            UV_PYTHON_BIN_DIR=/opt/uv/bin \
            bash /tmp/hermes-install.sh --skip-setup --non-interactive --skip-browser --commit "$HERMES_COMMIT" --hermes-home /opt/hermes-install ) \
    && rm -rf /home/hermes/.cache /home/hermes/.npm \
    && chown -R hermes:hermes /opt/uv /home/hermes

# `hermes` CLI lives in ~/.local/bin; managed Node (if any) in /opt/hermes-install/node/bin.
ENV PATH=/home/hermes/.local/bin:/opt/hermes-install/node/bin:/usr/local/bin:$PATH

# Enable the built-in Kanban UI plugin by default so the left-nav Kanban chip appears on first load
# (still respects explicit per-browser toggles saved in localStorage).
RUN grep -q '^  defaultEnabled: false,$' /opt/hermes-install/hermes-agent/apps/desktop/src/plugins/kanban/plugin.tsx \
    && sed -i 's/^  defaultEnabled: false,$/  defaultEnabled: true,/' /opt/hermes-install/hermes-agent/apps/desktop/src/plugins/kanban/plugin.tsx \
    && grep -q '^  defaultEnabled: true,$' /opt/hermes-install/hermes-agent/apps/desktop/src/plugins/kanban/plugin.tsx

# Build the webapp bundle into the image; users must not wait for it at boot.
RUN --mount=type=secret,id=build_ca,uid=1000,required=false \
    . /usr/local/lib/af-build-ca-env \
    && HERMES_HOME=/opt/hermes-install hermes webapp --build-only \
    && test -f /opt/hermes-install/hermes-agent/apps/desktop/dist-webapp/index.html

# Sorted into trees for the layers below.
USER root
RUN rm -rf /home/hermes/.npm /home/hermes/.cache \
    && for tree in tools installs cache hermes-agent/.build hermes-agent/node_modules hermes-agent/.git; do \
         mkdir -p "/split/$tree" && rmdir "/split/$tree" \
         && mv "/opt/hermes-install/$tree" "/split/$tree"; \
       done

FROM system
ENV HOME=/home/hermes
WORKDIR /home/hermes
ENV PATH=/home/hermes/.local/bin:/opt/hermes-install/node/bin:/usr/local/bin:$PATH

# The container runs as root at runtime so the Sandbox SDK can run mksquashfs,
# but hermes refuses to update a checkout owned by a different uid than the
# running one, so the install tree and uv's Python are root-owned. /home/hermes
# stays hermes-owned (runtime data, re-chowned at boot).
COPY --from=install --chown=0:0 /split/tools /opt/hermes-install/tools
COPY --from=install --chown=0:0 /split/installs /opt/hermes-install/installs
COPY --from=install --chown=0:0 /split/cache /opt/hermes-install/cache
COPY --from=install --chown=0:0 /opt/hermes-install /opt/hermes-install
COPY --from=install --chown=0:0 /split/hermes-agent/.build /opt/hermes-install/hermes-agent/.build
COPY --from=install --chown=0:0 /split/hermes-agent/node_modules /opt/hermes-install/hermes-agent/node_modules
COPY --from=install --chown=0:0 /split/hermes-agent/.git /opt/hermes-install/hermes-agent/.git
COPY --from=install --chown=0:0 /opt/uv /opt/uv
COPY --from=install --chown=1000:1000 /home/hermes /home/hermes
RUN chown root:root /opt/hermes-install /opt/hermes-install/hermes-agent /opt/uv

# --- Agent Flare additions ---
# Bundled plugin location: discovered like Hermes' own dashboard auth providers.
COPY --chown=root:root container/plugins/cloudflare_access /opt/hermes-install/hermes-agent/plugins/dashboard_auth/cloudflare_access
# Baked dev-sandbox terminal backend (route A). Per-user installs also work; baking makes it
# present for every user at the next image build. It stays inert until CF_DEV_SANDBOX_URL is set.
COPY --chown=root:root container/plugins/cloudflare_sandbox /opt/hermes-install/hermes-agent/plugins/cloudflare_sandbox
COPY --chown=root:root container/af_state.py /usr/local/lib/af_state.py
COPY --chown=root:root start-hermes.sh /usr/local/bin/start-hermes.sh
COPY --chown=root:root container/desktop-plugins/agent-flare/plugin.js /usr/local/lib/af-desktop-plugin.js
# af-python: Hermes' own venv, which provides ruamel.yaml for af_state.py.
# sandbox: typed in Hermes' terminal pane, which is always a shell beside Hermes, it opens a shell in the
# user's dev sandbox (the plugin's shell_client.py, which needs the venv's websockets).
# .install_method: the marker Hermes' own image carries. With it Hermes neither checks for nor offers an
# update: one applied in a container is gone at the next stop, and the version is this image's to set.
RUN chmod +x /usr/local/bin/start-hermes.sh \
    && printf 'docker\n' > /opt/hermes-install/hermes-agent/.install_method \
    && printf '#!/bin/sh\nexec %s "$@"\n' "$(ls -d /opt/hermes-install/installs/*/environments/*/venv/bin/python | head -1)" > /usr/local/bin/af-python \
    && chmod +x /usr/local/bin/af-python \
    && printf '#!/bin/sh\nexec /usr/local/bin/af-python /opt/hermes-install/hermes-agent/plugins/cloudflare_sandbox/shell_client.py "$@"\n' > /usr/local/bin/sandbox \
    && chmod +x /usr/local/bin/sandbox \
    && af-python -c "import websockets.sync.client" \
    && af-python -c "import ruamel.yaml" \
    && HERMES_HOME=/opt/hermes-install hermes --version

# The Worker reaches this through the sandbox, so wrangler must see the port.
EXPOSE 9120

# sandbox binary is ENTRYPOINT; CMD is spawned as child.
CMD ["/usr/local/bin/start-hermes.sh"]
