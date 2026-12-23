# OpenVSCode-Server, Dual-Subdomain Routing, Sandbox TTL & Curated AI Proxy

## Goal Description

Add browser-based **VS Code (`openvscode-server`)** directly inside the existing per-user `cf-dev-sandbox` container, served by the existing `agent-flare` Worker behind Cloudflare Access with:
1. **Clean Dual-Subdomain Routing (Same Worker):**
   - `agents.example.com/*` → Always **Hermes Agent** (`AgentSandbox`, root `/`, unchanged).
   - `code.example.com/*` (`AF_CODE_HOSTNAME`) → Always **VS Code** (`DevSandbox`, root `/`, never wakes `AgentSandbox`, zero subpath/webview quirks).
   - Both can run **simultaneously** in separate tabs sharing `/workspace`, with an optional read-only Launcher/Switcher at `/__af/launch` (and status-bar links between both apps).
2. **Zero-Data-Loss Migration for Existing Sandboxes:** Bake `openvscode-server` into [Dockerfile](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/Dockerfile) for new sandboxes, plus an automatic one-time fallback installer if an existing snapshotted sandbox doesn't have `/opt/openvscode-server` yet.
3. **Hardened Sandbox TTL & Overnight Protection:** Prevent forgotten VS Code tabs from keeping `standard-3` sandboxes alive overnight via real-input activity tracking (baked-in VS Code extension), 20m idle snapshot-and-stop (10m headless), a manual keep-awake picker up to 10h (`1h`, `2h`, `4h`, `8h`, `10h`), and an anti-reconnect wake gate—with **no** hard session cap so active marathon sessions (12h+) are never interrupted.
4. **Standalone Curated AI Gateway Proxy (`cf-ai-proxy`):** Expose an internal-only `http://ai.internal/v1` endpoint to **both** `DevSandbox` (VS Code / tools) and `AgentSandbox` (Hermes) via `container.interceptOutboundHttp`, backed by a **KV-stored model catalog** (editable live without redeploy) providing a curated `GET /v1/models` list and strict allowlist enforcement for `POST /v1/chat/completions` and `POST /v1/responses`, keeping raw Cloudflare AI Gateway credentials out of both containers.

```mermaid
flowchart TD
    Browser["Browser (Cloudflare Access)"]
    Worker["agent-flare Worker\n(hosts agents.example.com + code.example.com)"]
    Hermes["AgentSandbox DO (standard-2)\nHermes :9120 + R2 squashfs"]

    subgraph DevSandbox["DevSandbox DO (standard-3) — Container Snapshots (20 GB)"]
        Core["Container Core (PID 1: sleep infinity)\n/workspace + Toolchains + Chromium\nHandles /exec and /pty"]
        VSCode["openvscode-server :3000\n(Root /, lazy-started ONLY on code.example.com)"]
    end

    AIProxy["cf-ai-proxy Worker\n(Service Binding, no public route)"]
    AIG["Cloudflare AI Gateway\n(Curated Allowlist + Metadata)"]

    Browser -->|"HTTPS / WS"| Worker
    Worker -->|"agents.example.com/*"| Hermes
    Worker -->|"code.example.com/* (X-Sandbox-Key: af-sub)"| VSCode
    Hermes -->|"cfsandbox.internal (/exec, /pty only — never starts VS Code)"| Core
    Hermes -->|"http://ai.internal/v1 (Outbound Intercept)"| AIProxy
    VSCode -.->|"shares /workspace & disk"| Core
    DevSandbox -->|"http://ai.internal/v1 (Outbound Intercept)"| AIProxy
    AIProxy -->|"cf-aig-authorization + allowlist + surface metadata"| AIG
```

---

## User Review Required

> [!IMPORTANT]
> **Cloudflare Access & WAF Rule for `code.example.com`:**
> - Add `code.example.com` as a second custom domain route on the `agent-flare` Worker (`AF_CODE_HOSTNAME`).
> - Add `code.example.com` to your existing Cloudflare Access Application (so it shares the same `ACCESS_AUD_TAG`), **or** create a second Access Application and pass comma-separated AUD tags in `ACCESS_AUD_TAG`.
> - Ensure your existing `/__af/*` cross-site write WAF rule covers `code.example.com` as well as `agents.example.com`.

---

## Decisions Locked In

- **Routing:** Dual-subdomain on the same `agent-flare` Worker (`agents.example.com` → Hermes, `code.example.com` → VS Code at root `/`).
- **Existing Snapshots:** Automatic zero-data-loss one-time fallback installer for `/opt/openvscode-server` when missing from an older snapshot.
- **Sandbox TTL:** Real-input idle sleep (`20m` with VS Code active, `10m` headless) + manual keep-awake picker up to `10h` (`1h`, `2h`, `4h`, `8h`, `10h`) + anti-reconnect `parked` gate. **No hard session cap**—an active 12h+ session stays up uninterrupted, while walking away after 2h stops the sandbox 20m later even with the tab left open.
- **Model Catalog:** Stored in Cloudflare KV (`MODEL_CATALOG_KV`, cached in-memory for 30s) so the curated allowlist can be edited live without redeploying `cf-ai-proxy`.
- **AI Proxy Repository:** Developed in `nutmegitconsulting/dev-cf-ai-proxy` (fork of `nutmegitconsulting/cf-ai-proxy`), cloned at `/workspace/projects/agent-flare/dev-cf-ai-proxy`.

---

## Execution Strategy (Hybrid: Local Inference + Hydrogen Swarm)

To maximize local compute (`http://local-inference.internal/v1` serving `inkling-2-mini-hermes`, 26B Q4_K_M, 128k context) while keeping complex Durable Object edits reliable:

1. **Stage 1 — Local Inference Drafting (`inkling-2-mini-hermes`):**
   - A small Node helper script calls `http://local-inference.internal/v1/chat/completions` to draft self-contained greenfield code, pure logic, HTML templates, and unit tests:
     - `dev-cf-ai-proxy`: `wrangler.jsonc`, `src/catalog.ts`, `src/index.ts`, `tests/proxy.test.ts`
     - `dev-cf-dev-sandbox`: `vscode-ext/af-sandbox-ttl/*`, pure TTL/lease additions in `src/schedule.ts` + `tests/schedule.test.ts`
     - `dev-agent-flare`: `codeStartingPage`, `codeParkedPage`, and `launcherPage` HTML helpers in `src/pages.ts`
2. **Stage 2 — Coordinator Review & Test Gate:**
   - The coordinator reviews every generated file, applies it, and runs `npm test && npm run check`.
   - Any file that fails tests/typechecks or misses edge cases is kicked to a **Hydrogen** swarm worker to fix.
3. **Stage 3 — Parallel Hydrogen Swarm Workers:**
   - `worker-ai-proxy` (**Hydrogen**): Resolves any review/test failures in `dev-cf-ai-proxy` and verifies KV catalog + streaming + allowlist tests.
   - `worker-sandbox` (**Hydrogen**): Performs surgical edits in `dev-cf-dev-sandbox` (`Dockerfile`, `DevSandbox` lazy-start + zero-data-loss fallback + root proxy + `ai.internal` intercept + alarm TTL) and runs tests.
   - `worker-flare` (**Hydrogen**): Performs surgical edits in `dev-agent-flare` (`code.example.com` dispatch, `access.ts` multi-AUD, `AiProxyGateway` + `sandbox.ts` intercept, `providers.ts`, `render-wrangler.mjs`) and runs tests.
4. **Stage 4 — Final Coordinator Verification:**
   - Coordinator runs full test suites across all three repos, validates container build/smoke checks, and writes the walkthrough.

---

## Proposed Changes

Changes are grouped into three components in dependency order:
1. **`dev-cf-ai-proxy`** (`nutmegitconsulting/dev-cf-ai-proxy`, cloned into `/workspace/projects/agent-flare/dev-cf-ai-proxy`)
2. **`dev-cf-dev-sandbox`** (OpenVSCode-Server at root `/`, zero-data-loss fallback install, 3-layer TTL/lease, `ai.internal` intercept, activity extension)
3. **`dev-agent-flare`** (Dual-subdomain routing for `code.example.com`, `/__af/code/*` & `/__af/launch`, `ai.internal` intercept for Hermes)

---

### Component 1: Curated AI Gateway Proxy (`dev-cf-ai-proxy`)

Clone `nutmegitconsulting/dev-cf-ai-proxy` (fork of `nutmegitconsulting/cf-ai-proxy`) into `/workspace/projects/agent-flare/dev-cf-ai-proxy`. A minimal, zero-public-ingress Worker (`workers_dev: false`, `preview_urls: false`) bound via Service Binding to **both** `dev-cf-dev-sandbox` (`surface: "vscode"`) and `dev-agent-flare` (`surface: "hermes"`).

#### [NEW] [wrangler.jsonc](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/wrangler.jsonc)
- Defines `name: "cf-ai-proxy"`, `workers_dev: false`, `preview_urls: false`.
- Receives verified `X-AF-User` (`sub`) and `X-AF-Surface` (`"hermes"` | `"vscode"`) stamped by each caller's `AiProxyGateway` `WorkerEntrypoint` (stripping any container-supplied values).
- Bindings: `kv_namespaces: [{ binding: "MODEL_CATALOG_KV", id: "..." }]` (stores key `models.json` for live edits without redeploy; 30s in-memory cache with optional fallback var `DEFAULT_MODEL_CATALOG_JSON`).
- Vars: `AI_GATEWAY_BASE_URL` (e.g., `https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/compat`).
- Secret: `CLOUDFLARE_AI_API_TOKEN` (injected server-side; never enters any container).

#### [NEW] [catalog.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/catalog.ts)
- Pure module defining the curated model allowlist schema (`id`, `owned_by`, `upstream_model?`, `context_length?`), validation, and OpenAI `GET /v1/models` formatter:
  ```ts
  export interface CuratedModel {
    id: string;
    owned_by: string;
    upstream_model?: string; // optional alias mapping
    context_length?: number;
  }
  ```

#### [NEW] [index.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/index.ts)
- Handles:
  - `GET /v1/models` → Returns `{ object: "list", data: [...] }` containing **only** the curated allowlist.
  - `POST /v1/chat/completions` & `POST /v1/responses`:
    - Parses JSON body, checks `body.model` against the allowlist; returns `403 { error: { message: "model not allowed", type: "invalid_request_error" } }` if unlisted.
    - Maps `upstream_model` if aliased, forwards to `${AI_GATEWAY_BASE_URL}/chat/completions` or `/responses` with `Authorization: Bearer ${env.CLOUDFLARE_AI_API_TOKEN}` and `cf-aig-metadata: JSON.stringify({ user: sub, surface })`.
    - Streams response body directly back (preserving SSE `text/event-stream` for streaming completions).
  - Rejects all other paths with `404`.

#### [NEW] [proxy.test.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/tests/proxy.test.ts)
- Unit tests for `/v1/models` formatting, allowlist enforcement (allowed vs. blocked models), alias rewriting, header stripping/injection, and metadata stamping.

---

### Component 2: Dev Sandbox (`dev-cf-dev-sandbox`)

Adds `openvscode-server` (lazy-started on port `3000` at root `/`), a zero-data-loss fallback installer for existing snapshots, a tiny baked-in VS Code activity/status-bar extension, 3-layer TTL/lease management, and the `ai.internal` outbound intercept.

#### [NEW] [extension.js](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/vscode-ext/af-sandbox-ttl/extension.js) & [package.json](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/vscode-ext/af-sandbox-ttl/package.json)
- Tiny zero-dependency VS Code extension baked into the image under `/opt/openvscode-server/extensions/af-sandbox-ttl`:
  - Listens to *real* human input (`onDidChangeTextDocument`, `onDidChangeTextEditorSelection`, `onDidWriteTerminalData`, `onDidOpenTerminal`).
  - Sends a throttled `POST` (at most once per 60s, only when input occurred) to report real activity so idle heartbeats never fire on an untouched tab.
  - Polls lease/TTL status and renders a Status Bar item (`Sandbox: 18m left` with quick-pick actions: **Keep awake 1h / 2h / 4h / 8h / 10h**, **Save & Stop**, **Open Hermes**).

#### [MODIFY] [Dockerfile](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/Dockerfile)
- Downloads and verifies a pinned `openvscode-server` release (`linux-x64`) into `/opt/openvscode-server`.
- Copies the `af-sandbox-ttl` extension into `/opt/openvscode-server/extensions/af-sandbox-ttl`.
- Seeds default VS Code user settings (`/root/.openvscode-server/data/Machine/settings.json`) excluding `**/.secrets/**` from `search.exclude` and `files.watcherExclude` (plus `node_modules`).
- Adds `/etc/profile.d/ai-proxy.sh` exporting `OPENAI_BASE_URL=http://ai.internal/v1` and `OPENAI_API_KEY=sandbox-proxy`.
- Keeps `CMD ["sleep", "infinity"]` so headless Hermes sandboxes pay zero RAM for VS Code until opened.

#### [MODIFY] [schedule.ts](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/src/schedule.ts)
- Adds pure TTL/lease rules (mirroring [dev-agent-flare/src/lease.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/lease.ts), without a hard session cap):
  - `CODE_IDLE_LIMIT_MS` (default 20m when VS Code is active; `IDLE_LIMIT_MS = 10m` when headless).
  - `parseLeaseHours(value)` (accepts integer hours `1..10`, max `10h`), `nextLease()`, `leaseView()` — explicit keep-awake leases hold off idle sleep up to 10h when manually chosen (counted from the tap so renewing never stacks past 10h) and expire back to normal idle sleep.
  - `PARKED` flag semantics: after an idle or user stop, background requests (`mayStart = false`) cannot wake the container.

#### [MODIFY] [index.ts](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/src/index.ts)
- **Outbound Intercept (`ai.internal`):** Alongside `registerLocalInferenceIntercept()`, registers `container.interceptOutboundHttp("ai.internal", ...)` via an `AiProxyGateway` `WorkerEntrypoint` (stamping `X-AF-User` and `X-AF-Surface: vscode`) when `AI_PROXY` is bound.
- **Lazy-Start `openvscode-server` (`ensureCodeServer()`) with Zero-Data-Loss Fallback:**
  - Serialized via `this.exclusive()`.
  - Ensures container is running.
  - Checks if `/opt/openvscode-server/bin/openvscode-server` exists; if missing (an older snapshot predating this image), runs a one-time fallback download/extract of the pinned `openvscode-server` tarball + default settings (persisted on next snapshot—zero data loss).
  - Checks if port `3000` is listening; if not, launches:
    ```bash
    /opt/openvscode-server/bin/openvscode-server \
      --host 0.0.0.0 --port 3000 \
      --without-connection-token \
      --default-folder /workspace
    ```
    in the background and polls until port `3000` responds.
- **Root HTTP & WebSocket Proxy (`X-Sandbox-Surface: code`):**
  - When `agent-flare` routes `code.example.com/*` to `DevSandbox`, it stamps `X-Sandbox-Surface: code` and `X-Sandbox-May-Start: 1|0` (only `1` on top-level document loads).
  - If stopped/parked and `mayStart !== "1"`, returns `503 { state: "parked" | "asleep" }` so forgotten tabs' WebSocket reconnect loops never wake the container.
  - Otherwise proxies HTTP and WebSocket upgrades at root `/` directly to `this.ctx.container.getTcpPort(3000).fetch(request)`.
  - **Does NOT** mark passive WebSocket traffic as user activity.
- **Control Endpoints:**
  - `POST /code/activity` — Records real VS Code editor/terminal activity (`lastActivity`, `lastCodeActivity`).
  - `GET /code/lease`, `POST /code/lease` (`{ hours: 1..10 }`), `POST /code/stop`, `POST /code/wake` — Mirrors Hermes lease/parked controls (up to 10h when manually chosen).
  - Extends `GET /status` to report `code_running`, `parked`, `lease` view (`stopsAt`, `reason`, `warn`).
- **Updated `alarm()`:**
  - Respects active manual keep-awake leases (up to 10h, holding off idle sleep until `leaseUntil`); once expired or with no lease, enforces `CODE_IDLE_LIMIT_MS` (20m) when VS Code is running or `IDLE_LIMIT_MS` (10m) when headless.
  - On stop (idle or user stop): snapshots container, closes PTYs, destroys container, sets `parked = true` so open VS Code tabs cannot auto-wake it.

#### [MODIFY] [wrangler.jsonc](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/wrangler.jsonc) & [render-wrangler.mjs](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/scripts/render-wrangler.mjs)
- Adds optional `// AI_PROXY_SERVICE_SLOT` rendered when `AF_AI_PROXY_WORKER` is set, binding `AI_PROXY` to `cf-ai-proxy`.
- Adds optional var `CODE_IDLE_MINUTES` (default `20`).

#### [MODIFY] [schedule.test.ts](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/tests/schedule.test.ts) & [devsandbox.test.ts](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/tests/devsandbox.test.ts)
- Adds unit tests for lease/cap expiration, parked-state wake blocking, lazy-start idempotency, and root VS Code proxying.

---

### Component 3: Dual-Subdomain Routing & Hermes AI Proxy (`dev-agent-flare`)

Updates `dev-agent-flare` so `agents.example.com` always serves Hermes (`AgentSandbox`), `code.example.com` always serves VS Code (`DevSandbox`) at root `/` without touching `AgentSandbox`, and Hermes also gets `http://ai.internal/v1`.

#### [MODIFY] [access.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/access.ts)
- Allows `ACCESS_AUD_TAG` to be either a single AUD tag or a comma-separated list of AUD tags (in case `agents.example.com` and `code.example.com` use separate Access Applications).

#### [MODIFY] [pages.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/pages.ts)
- Adds `codeStartingPage()` and `codeParkedPage()` (mirroring `startingPage()` / `parkedPage()`, targeting `/__af/code/status` and `POST /__af/code/wake`).
- Adds optional `launcherPage(email, hermesHost, codeHost)` at `GET /__af/launch` (read-only status overview with links to open/stop either app).

#### [MODIFY] [index.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/index.ts)
- **VS Code Control Routes (`/__af/code/*` — protected by existing `/__af/*` WAF rule):**
  - `GET /__af/code/status`, `POST /__af/code/wake`, `POST /__af/code/stop`, `GET/POST /__af/code/lease`, `POST /__af/code/activity` → forwards to `DEV_SANDBOX` with `X-Sandbox-Key: af-<sub>`.
  - `GET /__af/launch` & `GET /__af/launcher/status` → read-only overview of both Hermes and VS Code (never wakes either container).
- **Hostname Dispatch (`CODE_HOSTNAME`):**
  - When `new URL(c.req.url).hostname === c.env.CODE_HOSTNAME` (and path is not `/__af/*`):
    - Checks `env.DEV_SANDBOX` (returns `503` if unbound).
    - Stamps `X-Sandbox-Key: af-<sub>`, `X-Sandbox-Surface: code`, and `X-Sandbox-May-Start: ${isDocumentLoad(req) ? "1" : "0"}`, strips Access cookies/headers (`forProxy()`).
    - Proxies HTTP and WebSocket upgrades directly to `env.DEV_SANDBOX` at root `/` — **never calls `sandboxFor()` / `AgentSandbox`**.
    - Renders `codeParkedPage()` or `codeStartingPage()` when `DEV_SANDBOX` returns parked/starting on a document load.
  - On the main hostname (`agents.example.com`), everything continues routing to `AgentSandbox` (Hermes) unchanged.

#### [MODIFY] [gateway.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/gateway.ts), [sandbox.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/sandbox.ts), [env.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/env.ts), [providers.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/providers.ts)
- Adds `CODE_HOSTNAME?: string` and `AI_PROXY?: Fetcher` to `env.ts`.
- Adds `AI_PROXY_INTERNAL_HOST = "ai.internal"` and an `AiProxyGateway` `WorkerEntrypoint` in `gateway.ts` (mirroring `SandboxGateway`) that stamps verified `X-AF-User: sub` and `X-AF-Surface: hermes`, strips container-supplied auth/identity headers, and forwards to `this.env.AI_PROXY`.
- In `AgentSandbox.hydrate()` (`sandbox.ts`), registers `surface.container.interceptOutboundHttp("ai.internal", surface.exports.AiProxyGateway({ props: { sub: identity.sub } }))` whenever `this.env.AI_PROXY` is bound (fail-soft, same pattern as `DEV_SANDBOX` and `LOCAL_INFERENCE`).
- Updates `validateProviders()` in `providers.ts` to permit `http://*.internal` base URLs so Hermes templates can point directly at `http://ai.internal/v1` with `discover_models: true`.

#### [MODIFY] [wrangler.example.jsonc](file:///workspace/projects/agent-flare/dev-agent-flare/wrangler.example.jsonc) & [render-wrangler.mjs](file:///workspace/projects/agent-flare/dev-agent-flare/scripts/render-wrangler.mjs)
- Adds optional `AF_CODE_HOSTNAME` (renders second custom domain route + `CODE_HOSTNAME` var) and `AF_AI_PROXY_WORKER` (renders `AI_PROXY` service binding).

---

## Verification Plan

### Automated Tests
1. **`dev-cf-ai-proxy` unit tests:**
   ```bash
   cd /workspace/projects/agent-flare/dev-cf-ai-proxy && npm test && npm run check
   ```
   Verifies `/v1/models` curated response, strict allowlist rejection (`403`), upstream URL/header rewriting, and `cf-aig-metadata` injection (`surface: "vscode"` vs `"hermes"`).
2. **`dev-cf-dev-sandbox` unit & type checks:**
   ```bash
   cd /workspace/projects/agent-flare/dev-cf-dev-sandbox && npm test && npm run check
   ```
   Verifies lease/cap math, idle sleep + parked wake-gate rules, `render-wrangler.mjs` `AI_PROXY` slot rendering, and `DevSandbox` routing.
3. **`dev-agent-flare` unit & type checks:**
   ```bash
   cd /workspace/projects/agent-flare/dev-agent-flare && npm test
   ```
   Verifies `agents.example.com` routes to `AgentSandbox`, `code.example.com` routes to `DEV_SANDBOX` without waking `AgentSandbox`, `/__af/code/*` stamps `X-Sandbox-Key` strictly from the verified Access JWT, and `AiProxyGateway` stamps verified `sub` + `hermes`.
4. **Container image build & smoke check:**
   Build `dev-cf-dev-sandbox/Dockerfile` locally and verify `openvscode-server --version`, extension presence, `/root/.openvscode-server/data/Machine/settings.json`, and existing Playwright/Chromium smoke checks pass.

### Manual Verification
1. **Independent & Concurrent Boot:**
   - Visit `https://code.example.com/` → boots only `DevSandbox`, loads OpenVSCode-Server at root `/` on `/workspace`. Confirm via `/__af/admin` that `AgentSandbox` is still asleep.
   - Visit `https://agents.example.com/` in a second tab → boots `AgentSandbox` (Hermes). Confirm both work concurrently and see live file edits in `/workspace`.
   - Confirm Hermes running `/exec` in `DevSandbox` does **not** start `openvscode-server` when `code.example.com` hasn't been visited.
2. **Zero-Data-Loss Fallback:**
   - On a pre-existing snapshotted sandbox without `/opt/openvscode-server`, open `https://code.example.com/` → verify fallback installer populates `/opt/openvscode-server` while preserving all files in `/workspace` (including `/workspace/.secrets`).
3. **Overnight / Forgotten Tab TTL:**
   - Leave `https://code.example.com/` open untouched past `CODE_IDLE_LIMIT_MS`.
   - Confirm `DevSandbox` snapshots and stops, WebSockets close, and the open tab's reconnect attempts do **not** wake the container.
   - Reload `https://code.example.com/` → verify `codeParkedPage()` appears and clicking **Wake** restores the snapshot cleanly.
4. **Curated AI Proxy (`http://ai.internal/v1`) on Both Surfaces:**
   - From VS Code integrated terminal (and from Hermes): `curl -s http://ai.internal/v1/models` → verify only the curated handful of models appear.
   - Test a curated model via `POST http://ai.internal/v1/chat/completions` → succeeds through Cloudflare AI Gateway with `cf-aig-metadata` tagging `user` and `surface`.
   - Test an unapproved model ID → returns `403`.
   - Configure Cline / Roo / Continue in VS Code with Base URL `http://ai.internal/v1` → verify webviews, model picker, and streaming chat work cleanly at root `/`.
