# DinD, Zero-Public-DNS HTTPS AI Proxy, Hermes v1.0.x & Multi-Profile Support

## Goal Description

Four coordinated upgrades to the Agent Flare + OpenVSCode-Server + AI Proxy platform:
1. **Docker-in-Docker (DinD) inside `dev-cf-dev-sandbox`:** Enable real `docker build`, `docker run`, `docker compose`, and `wrangler containers` workflows inside each user's `DevSandbox` microVM using Cloudflare's official DinD flags (`--iptables=false --ip6tables=false --ip-forward=false --exec-opt native.cgroupdriver=cgroupfs`), with snapshot-safe disk hygiene for Cloudflare's 20 GB Container Snapshot limit.
2. **Zero-Public-DNS HTTPS Hostname + Per-User AI Gateway Routing + Admin UI for `dev-cf-ai-proxy`:**
   - Keep `dev-cf-ai-proxy` **completely private** (`workers_dev: false`, `preview_urls: false`, **no public DNS record**).
   - Intercept a real public-TLD HTTPS hostname (configurable via `AI_PROXY_HOSTNAME`, default `https://cf-aig-proxy.dev/v1` — **no DNS published**, never `.internal`/`.local`) via **`container.interceptOutboundHttps()`** on both `DevSandbox` and `AgentSandbox`, trusting Cloudflare's mounted ephemeral CA (`/etc/cloudflare/certs/cloudflare-containers-ca.crt`).
   - Add **per-user AI Gateway routing** (`users.json` in KV) and **verified upstream user headers** (`cf-aig-metadata`, `X-AF-User`, `X-AF-User-Label`, `X-AF-Surface`, optional `extra_headers`) on `dev-cf-ai-proxy`.
   - Expose `dev-cf-ai-proxy`'s **Admin UI** behind `agent-flare`'s existing Cloudflare Access + `ADMIN_EMAILS` + WAF-protected **`/__af/admin/ai/*`** route over the private Service Binding.
3. **Upgrade Hermes Agent in `dev-agent-flare` to `v1.0.5`:** Bump `HERMES_COMMIT` in [Dockerfile](file:///workspace/projects/agent-flare/dev-agent-flare/Dockerfile#L76) from `v0.23.2` (`31ce88f`) to **`v1.0.5`** (`e84079c39520fd83a678a41cbeaab2c01dc4c114`), and verify `af_state.py`, `start-hermes.sh`, and the `cloudflare_sandbox` plugin against the v1.0.5 webapp/profile internals.
4. **Multi-Profile Hermes Agents Sharing One `DevSandbox`:** Allow creating additional Hermes agent profiles (each with its own config, memory, sessions, and working tree under `/workspace`) that all seamlessly connect to the user's **same** `DevSandbox` container (and VS Code workspace).

```mermaid
flowchart TD
    AdminBrowser["Admin Browser (Cloudflare Access + ADMIN_EMAILS)"]
    Worker["agent-flare Worker\n(/__af/admin/ai/* ──▶ AI_PROXY binding)"]

    subgraph AgentSandbox["AgentSandbox DO (Hermes v1.0.5 — Single Container per User)"]
        DefaultProfile["Default Profile (~/.hermes)"]
        ExtraProfiles["Additional Profiles (~/.hermes/profiles/<name>)\nOwn config, memory, sessions & /workspace tree"]
    end

    Sandbox["DevSandbox DO (standard-3)\n• /workspace (shared across all profiles + VS Code)\n• openvscode-server :3000 (lazy-started)\n• dockerd (DinD, lazy-started)\n• interceptOutboundHttps(cf-aig-proxy.dev)"]
    LocalInf["local-inference.internal\n(Workers VPC — untouched)"]
    AIProxy["dev-cf-ai-proxy (PRIVATE: workers_dev: false)\n• KV Curated Catalog (models.json)\n• KV Per-User Gateways (users.json)\n• /admin UI screens"]
    AIGDefault["Cloudflare AI Gateway\n(Default Gateway)"]
    AIGUser["Cloudflare AI Gateway\n(Per-User Gateway)"]

    AdminBrowser -->|"HTTPS /__af/admin/ai/*"| Worker
    Worker -->|"Service Binding"| AIProxy
    AgentSandbox -->|"cfsandbox.internal (all profiles share 1 DevSandbox)"| Sandbox
    AgentSandbox -->|"http://local-inference.internal/v1"| LocalInf
    Sandbox -->|"http://local-inference.internal/v1"| LocalInf
    AgentSandbox -->|"https://cf-aig-proxy.dev/v1 (no public DNS)"| AIProxy
    Sandbox -->|"https://cf-aig-proxy.dev/v1 (no public DNS)"| AIProxy
    AIProxy -->|"default user + verified headers"| AIGDefault
    AIProxy -->|"mapped user + verified headers"| AIGUser
```

---

## User Review Required

> [!IMPORTANT]
> **Cloudflare DinD Flags & 20 GB Snapshot Cap:**
> Matches Cloudflare's official Sandbox DinD guide: `dockerd` runs with `--iptables=false --ip6tables=false --ip-forward=false --exec-opt native.cgroupdriver=cgroupfs`. `/etc/docker/daemon.json` adds log rotation (`10m` × 3) and `buildx` GC (`2GB` keep-storage), and `DevSandbox.save()` gracefully stops inner containers before taking a Container Snapshot.

> [!IMPORTANT]
> **HTTPS Interception CA Trust (`interceptOutboundHttps`) & Snapshot Refresh:**
> `interceptOutboundHttps()` must be registered **before** `container.start()`. Cloudflare mounts a fresh ephemeral CA at `/etc/cloudflare/certs/cloudflare-containers-ca.crt` on every container instance boot/restore (it never "expires next week"). Because Container Snapshots persist `/usr/local/share/ca-certificates/`, our boot hook re-runs `/usr/local/bin/trust-cf-ca.sh` on **every** boot/restore to overwrite the cert from the fresh mount and run `update-ca-certificates`, plus sets `NODE_EXTRA_CA_CERTS` and `SSL_CERT_FILE`.

---

## Decisions Locked In

- **`dockerd` startup:** Lazy-start on the first `docker` command via `/usr/local/bin/docker` wrapper.
- **Default intercepted HTTPS hostname (`AI_PROXY_HOSTNAME`):** `cf-aig-proxy.dev` (real `.dev` TLD, no public DNS published, configurable via env var).
- **Hermes version:** **`v1.0.5`** (`e84079c39520fd83a678a41cbeaab2c01dc4c114`).
- **Profile topology:** Native Hermes v1.0.5 profiles inside the user's `AgentSandbox` container (`~/.hermes/profiles/<name>/`), all sharing `cfsandbox.internal` → the user's same `DevSandbox` (with per-profile working trees under `/workspace`).

---

## Proposed Changes

### Component 1: `dev-cf-ai-proxy` (Private Worker, Per-User Gateway Routing, Upstream User Headers & Admin UI)

#### [MODIFY] [wrangler.jsonc](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/wrangler.jsonc)
- Keeps `"workers_dev": false` and `"preview_urls": false` (zero public exposure, zero public DNS).
- Vars: `AI_GATEWAY_ACCOUNT_ID`, `AI_GATEWAY_DEFAULT_ID` (and/or `AI_GATEWAY_BASE_URL`), `DEFAULT_MODEL_CATALOG_JSON`.
- Secret: `CLOUDFLARE_AI_API_TOKEN` (upstream only; never enters any container).

#### [NEW] [users.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/users.ts)
- KV-backed per-user AI Gateway routing (`users.json` in `MODEL_CATALOG_KV`, 30s in-memory cache):
  ```ts
  export interface UserGatewayRule {
    user: string;                           // Access sub or user key
    label?: string;                         // Optional email / display name
    gateway_id?: string;                    // Cloudflare AI Gateway slug (uses AI_GATEWAY_ACCOUNT_ID)
    gateway_base_url?: string;              // Optional full override URL
    extra_headers?: Record<string, string>; // Optional per-user headers forwarded to AI Gateway
    disabled?: boolean;                     // Instant per-user kill switch
  }
  ```
- `resolveUserRoute(user, rules, env)`: resolves the user's assigned AI Gateway URL (`https://gateway.ai.cloudflare.com/v1/${accountId}/${rule.gateway_id}/compat`), blocks if `disabled: true` (`403`), or falls back to default `AI_GATEWAY_BASE_URL`.

#### [NEW] [admin.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/admin.ts)
- Server-rendered dark HTML Admin UI (matching `dev-agent-flare`'s `/__af/admin` theme, zero frontend build step), mounted at `/admin/*` (proxied from `agent-flare`'s `/__af/admin/ai/*` with `X-AF-Admin-Prefix: /__af/admin/ai`):
  - `GET /admin` & `GET/POST /admin/users`: list/add/edit/delete per-user AI Gateway mappings (`user`, `label`, `gateway_id`, `extra_headers`, `disabled`).
  - `GET/POST /admin/models`: live editor for the curated `models.json` catalog in KV (validates JSON before saving, immediately clears in-memory cache).

#### [MODIFY] [index.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/index.ts)
- Routes `/admin` and `/admin/*` to `handleAdmin(request, env)` (requires verified `X-AF-Admin: 1` stamped by `agent-flare` after Access + `ADMIN_EMAILS` check; returns `403` otherwise).
- For `/v1/models`, `/v1/chat/completions`, `/v1/responses`:
  - Reads verified `X-AF-User` and `X-AF-Surface` stamped by `AiProxyGateway` (never trusts client headers).
  - Resolves per-user AI Gateway via `resolveUserRoute()` (`403` if user disabled), enforces curated model allowlist (`403` if unlisted).
  - Forwards verified user identity headers upstream to Cloudflare AI Gateway:
    - `cf-aig-metadata: JSON.stringify({ user, label, surface, gateway })`
    - `X-AF-User: <user>`
    - `X-AF-User-Label: <label>` (when set)
    - `X-AF-Surface: <surface>` (`hermes` | `vscode`)
    - Optional per-user `extra_headers` from `/admin/users`.

#### [MODIFY] [proxy.test.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/tests/proxy.test.ts)
- Adds unit tests for per-user gateway URL resolution, disabled-user `403`, upstream user header forwarding (`X-AF-User`, `X-AF-User-Label`, `X-AF-Surface`, `cf-aig-metadata`, `extra_headers`), and `/admin/*` KV CRUD + `X-AF-Admin` gate.

---

### Component 2: `dev-cf-dev-sandbox` (DinD + `interceptOutboundHttps` CA Trust)

#### [MODIFY] [Dockerfile](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/Dockerfile)
- Installs Docker Engine + CLI + Buildx + Compose (`docker.io` / official Docker repo for Debian Trixie, `containerd`, `iptables`, `fuse-overlayfs`).
- Writes `/etc/docker/daemon.json` with Cloudflare's required flags + snapshot disk hygiene:
  ```json
  {
    "storage-driver": "overlay2",
    "exec-opt": ["native.cgroupdriver=cgroupfs"],
    "iptables": false,
    "ip6tables": false,
    "ip-forward": false,
    "log-driver": "json-file",
    "log-opts": { "max-size": "10m", "max-file": "3" },
    "builder": { "gc": { "enabled": true, "defaultKeepStorage": "2GB" } }
  }
  ```
- Installs lazy-start wrapper `/usr/local/bin/docker` (and `/usr/local/bin/ensure-dockerd`) that starts `dockerd` on first use (with `vfs` fallback if needed), logs to `/var/log/dockerd.log`, and waits up to 15s for `/var/run/docker.sock`.
- Adds container boot CA trust helper `/usr/local/bin/trust-cf-ca.sh` (copies `/etc/cloudflare/certs/cloudflare-containers-ca.crt` into `/usr/local/share/ca-certificates/` + `update-ca-certificates` when present) and exports `NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt` + `SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt` in `/etc/profile.d/`.
- Updates `/etc/profile.d/ai-proxy.sh` to use `https://${AI_PROXY_HOSTNAME}/v1` (configurable, real public TLD, no `.internal`).

#### [MODIFY] [index.ts](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/src/index.ts), [wrangler.jsonc](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/wrangler.jsonc), [wrangler.prod.jsonc](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/wrangler.prod.jsonc), [render-wrangler.mjs](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/scripts/render-wrangler.mjs)
- Registers `container.interceptOutboundHttps(aiProxyHostname, AiProxyGateway)` **before** `container.start()` in `boot()` (and on DO restart) using `AI_PROXY_HOSTNAME` var (default `cf-aig-proxy.dev`) — completely separate from `interceptOutboundHttp("local-inference.internal", ...)`.
- Runs `/usr/local/bin/trust-cf-ca.sh` after boot so `curl`, Python, and VS Code extensions trust `https://${AI_PROXY_HOSTNAME}/v1`.
- In `DevSandbox.save()` (before `snapshotContainer()`): runs best-effort graceful stop of running inner Docker containers (`docker stop -t 5 $(docker ps -q)` if `/var/run/docker.sock` exists) so snapshots stay clean.
- Updates [devsandbox.test.ts](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/tests/devsandbox.test.ts) and [render-wrangler.test.mjs](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/tests/render-wrangler.test.mjs).

---

### Component 3: `dev-agent-flare` (`interceptOutboundHttps`, `/__af/admin/ai/*`, Hermes v1.0.x & Multi-Profile Sandbox Wiring)

#### [MODIFY] [Dockerfile](file:///workspace/projects/agent-flare/dev-agent-flare/Dockerfile) & [start-hermes.sh](file:///workspace/projects/agent-flare/dev-agent-flare/start-hermes.sh)
- Bump `HERMES_COMMIT` to **`v1.0.5`** (`e84079c39520fd83a678a41cbeaab2c01dc4c114`).
- Trust Cloudflare's mounted interception CA (`/etc/cloudflare/certs/cloudflare-containers-ca.crt`) on boot if present so Hermes trusts `https://cf-aig-proxy.dev/v1`.
- Export `CF_DEV_SANDBOX_URL=http://cfsandbox.internal` in `start-hermes.sh` (when `/home/hermes/.hermes/.env` has it) so **all** Hermes profiles—including ones created mid-session without a container reboot—inherit `CF_DEV_SANDBOX_URL` automatically.

#### [MODIFY] [af_state.py](file:///workspace/projects/agent-flare/dev-agent-flare/container/af_state.py) & [cloudflare_sandbox/\_\_init\_\_.py](file:///workspace/projects/agent-flare/dev-agent-flare/container/plugins/cloudflare_sandbox/__init__.py)
- Ensure `_profiles_dev_sandbox()` in `af_state.py` also propagates `CF_DEV_SANDBOX_URL` into `profiles/*/.env` (and verifies `plugins.enabled: [cloudflare-sandbox]` + `terminal.backend: cloudflare_sandbox`) and supports per-profile working trees under `/workspace` (e.g., `/workspace/profiles/<name>` or git worktrees) while keeping `X-Sandbox-Key: af-<sub>` pointed at the **same** `DevSandbox`.
- Add a clean profile provisioning endpoint/helper (e.g., `POST /__af/profiles` or admin/user UI action) to create a new Hermes profile pre-wired with `cloudflare_sandbox`, optional `terminal.cwd` under `/workspace`, and the `https://cf-aig-proxy.dev/v1` provider.
- Audit `cloudflare_sandbox/__init__.py` (`get_workspace_fs` / `web_git._run` hooks) and `af_state.py` (`profile_path_is_private`) for compatibility with Hermes v1.0.x.

#### [MODIFY] [sandbox.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/sandbox.ts), [gateway.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/gateway.ts), [env.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/env.ts), [admin.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/admin.ts), [wrangler.example.jsonc](file:///workspace/projects/agent-flare/dev-agent-flare/wrangler.example.jsonc), [render-wrangler.mjs](file:///workspace/projects/agent-flare/dev-agent-flare/scripts/render-wrangler.mjs)
- Adds `AI_PROXY_HOSTNAME` var (default `cf-aig-proxy.dev`) and registers `interceptOutboundHttps(aiProxyHostname, AiProxyGateway)` for `AgentSandbox` (plus trusting `/etc/cloudflare/certs/cloudflare-containers-ca.crt` in `container/build-ca-env.sh` / `start-hermes.sh` if present).
- Adds **`/__af/admin/ai` and `/__af/admin/ai/*`** inside the existing Access + `ADMIN_EMAILS`-protected `admin` Hono router (`src/admin.ts` / `src/index.ts`), stamping `X-AF-Admin: 1` and `X-AF-Admin-Prefix: /__af/admin/ai` and forwarding to `env.AI_PROXY` over the private Service Binding. Adds an **AI Proxy** nav link to the `/__af/admin` header.
- Updates Worker unit tests under `tests/worker/`.

---

## Verification Plan

### Automated Tests
1. `cd /workspace/projects/agent-flare/dev-cf-ai-proxy && npm test && npm run check`
2. `cd /workspace/projects/agent-flare/dev-cf-dev-sandbox && npm test && npm run check`
3. `cd /workspace/projects/agent-flare/dev-agent-flare && npm test && npx tsc --noEmit`

### Manual Verification (After Deploy)
1. **DinD inside `DevSandbox`:**
   - Open VS Code terminal → run `docker version`, `docker run --rm hello-world`, and `docker build` on a sample Dockerfile.
   - Verify `dockerd` lazy-starts cleanly, `docker compose version` works, and Container Snapshot succeeds cleanly after idle stop.
2. **Zero-Public-DNS HTTPS AI Proxy + Untouched `local-inference.internal`:**
   - Confirm `dig cf-aig-proxy.dev` has no public DNS record pointing to your proxy and `dev-cf-ai-proxy` has no `workers.dev` route.
   - From VS Code terminal & Hermes: `curl -s https://cf-aig-proxy.dev/v1/models` succeeds with valid TLS and returns only the curated KV model list; `curl -s http://local-inference.internal/v1/models` continues returning `inkling-2-mini-hermes` unaffected.
   - Open `https://agents.example.com/__af/admin/ai` → assign a user a custom AI Gateway slug, edit `models.json`, and verify requests route to that user's gateway with `X-AF-User`, `X-AF-User-Label`, `X-AF-Surface`, and `cf-aig-metadata`.
