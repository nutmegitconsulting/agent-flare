# Implementation Plan: Two-Path Antigravity Integration (`agy --hub` in Hermes), Unified 1h Lifecycle Control & Safe Kanban Bridge

**Date:** 2026-12-25  
**Status:** Approved — Executing  
**Supersedes:** `2026-12-25_antigravity-integration-review.md`  
**Scope:** `dev-agent-flare` and `dev-cf-dev-sandbox` (dev rollout first; upstream promotion via reviewed PRs)

---

## Goal & Scope

1. **Path 1 — Technical / IDE workflow (existing, unchanged):** `Google.google-antigravity` inside `coder/code-server` on `<CODE_HOSTNAME>` using `/proxy/<port>/...`.
2. **Path 2 — Clean, non-technical workflow (new):** A **"Google Antigravity"** item in Hermes Agent's **left navigation** (`/af-agy`) opening `agy --hub` full-bleed inside Hermes via same-origin `/agy-hub/*` proxied directly to `DEV_SANDBOX` — **no separate hostname, no mode picker, no terminal required.**
3. **Unified 1-Hour Lifecycle & Status Pane (new):** Align Hermes (`AgentSandbox`) default idle timeout (`SLEEP_AFTER` / `IDLE_DEFAULT_MS`) to **`1h`** (matching `DevSandbox`'s `60m`), link `/af-agy` iframe activity to **both** idle timers, and upgrade Hermes' bottom-right status bar chip into a single unified pane managing both containers together.
4. **Safe Antigravity → Hermes Kanban Bridge (new):** Give Antigravity inside `DevSandbox` (both `--hub` and `code-server`) zero-secret access to all 39 Hermes Kanban HTTP routes (`/api/plugins/kanban/*`) via Cloudflare's **HTTPS outbound-intercept** pattern (`https://hermes-kanban.dev` → `KanbanProxyGateway` → `AGENT_FLARE` (`KanbanGateway`) → `AgentSandbox:9120`), exposed via a **3-tool Thin MCP** (`kanban_read`, `kanban_write`, `kanban_file`) paired with a **progressive-disclosure global Antigravity Skill** (`~/.gemini/config/skills/hermes-kanban/`).

**Explicitly deferred / out of scope:**
- Custom `~/.gemini` / Artifacts file browser drawer (evaluate `agy --hub`'s native Artifacts UI first).
- Custom headless OAuth sign-in modal inside `/af-agy` (rely on `agy --hub`'s built-in sign-in or terminal fallback).
- Hermes ACP in `code-server` (Phase 2 follow-on).
- Standalone Linux Antigravity IDE, `xterm.js` CLI control pane, `agy acp` native chat UI, and `agy remote-control`.

---

## Confirmed Decisions

1. **Kanban wake behavior:** Return HTTP `503` with `{ error: "go wake the sandbox" }` if `AgentSandbox` is asleep/parked. Do not auto-wake `AgentSandbox`.
2. **Kanban write scope:** Full scope across all 39 documented `/api/plugins/kanban/*` HTTP routes in Hermes commit `a6a70598`. Gateway strictly blocks all non-Kanban paths (`/api/env`, `/api/host-terminal`, `/api/config`, `/api/fs`, etc.) and traversal attempts.
3. **Kanban MCP & docs shape:** Thin 3-tool MCP (`kanban_read`, `kanban_write`, `kanban_file`) + MCP resource `kanban://api-reference` + global Antigravity Skill (`~/.gemini/config/skills/hermes-kanban/{SKILL.md,references/api.md}`).
4. **Hermes auth for `KanbanGateway`:** Short-lived (60s) Worker-minted `"s2s"` HMAC bearer token signed with `deriveUserSecret(MASTER_KEY, "webapp-auth", sub)`, admitted by `CloudflareAccessProvider.issued_to_native_app` (never admitting browser `"at"` cookies).
5. **Activity & unified 1h lifecycle:** `/af-agy` iframe input updates **both** `DevSandbox` and `AgentSandbox` idle timers; Kanban calls while `AgentSandbox` is awake call `noteUserAction(true)`; Hermes default `SLEEP_AFTER` / `IDLE_DEFAULT_MS` is **`1h`**; bottom-right status chip manages both containers together.
6. **Nav label & chrome:** Left-nav label **`Google Antigravity`** (`/af-agy`, `order: 55` above `Sandbox Profiles`), 100% full-bleed iframe.
7. **Pre-installed `agy` & zero-reset upgrades:** Pinned `agy 1.6.4` (SHA-512 verified) in `dev-cf-dev-sandbox/Dockerfile` with fallback/in-place upgrade on older snapshots; `ensureKanbanAssets()` materializes/upgrades relay, MCP server, skill docs, and idempotent `mcp_config.json` merge without losing existing `/workspace` data.
8. **Deploy order:** `dev-agent-flare` **FIRST** (exports `KanbanGateway`), then set `AF_AGENT_FLARE_WORKER` secret on `dev-cf-dev-sandbox` (`${{ secrets.* }}` only) and deploy `dev-cf-dev-sandbox` **SECOND**.

---

## Live Verification Notes (`agy --hub` 1.6.4)

- Startup stdout banner: `➜  Open in your browser:  http://localhost:<port>/#t=<token>`
- HTTP response headers: `content-security-policy: frame-ancestors 'self' http://localhost:* ...; report-uri ..., img-src ...` (no `script-src` restriction, no `X-Frame-Options`, `content-encoding: gzip`).
- Server version `2.43.0`, CLI version `1.6.4`.

---

## Implementation Summary & Verification

### 1. `dev-agent-flare` (Deploy FIRST)
- `container/plugins/cloudflare_access/__init__.py`: `issued_to_native_app` for `"s2s"` bearer tokens; `verify_session` accepts `"at"` or `"s2s"`.
- `src/sandbox.ts`: `IDLE_DEFAULT_MS = 60 * 60_000`; `kanbanFetch()` checks `PARKED_KEY`/`stopping`/`isRunning()` before any container call and refreshes `noteUserAction(true)`.
- `src/gateway.ts`: `normalizeKanbanPath`, `mintWebappS2sToken`, `KanbanGateway`, and `X-Sandbox-User-Sub` in `SandboxGateway`.
- `src/code-proxy-rewrite.ts`: fix `appendFrameAncestors` replacing `'none'`; add `replaceHistoryInIframe` option.
- `src/index.ts`: export `KanbanGateway`, `1h` default, `X-Sandbox-User-Sub` stamping, `/__af/agy/{status,wake,activity,lease,stop}`, `/agy-hub` + `/agy-hub/*` proxy with CSRF + explicit WS `Origin` check + `X-Sandbox-May-Start: 0` + `CODE_HOSTNAME` 404.
- `container/desktop-plugins/agent-flare/plugin.js`: unified bottom-right status chip + full-bleed `AgyHubPage` (`/af-agy`) with dual activity reporting and parked-state iframe unmount.
- `wrangler.example.jsonc`: `"SLEEP_AFTER": "1h"`.
- Unit & container tests: `tests/worker/{code-proxy-rewrite,gateway,routing}.test.ts` and `tests/container/test_cloudflare_access.py`.

### 2. `dev-cf-dev-sandbox` (Deploy SECOND, after setting `AF_AGENT_FLARE_WORKER` secret)
- `container/af-agy-hub-relay.mjs`: zero-dep Node 24 HTTP + WS proxy (`0.0.0.0:4401` → `127.0.0.1:4400`), strips external headers, rewrites `Host`/`Origin` and `Location`.
- `container/af-hermes-kanban-mcp.mjs`: zero-dep Node 24 stdio MCP server exposing `kanban_read`, `kanban_write`, `kanban_file`, and resource `kanban://api-reference`.
- `container/skills/hermes-kanban/{SKILL.md,references/api.md}`: progressive-disclosure skill + full 39-route Hermes `a6a70598` reference.
- `src/hub-assets.ts`: versioned base64 bundle for zero-reset in-place upgrades.
- `Dockerfile`: pinned `agy 1.6.4` (SHA-512), copies relay/MCP/skill, seeds `mcp_config.json`.
- `src/index.ts`: `KanbanProxyGateway`, `registerKanbanIntercept()`, `userSub` persistence, `ensureKanbanAssets()`, `ensureAgyHub()`, `hubRunning` 60m timer, `agy-hub` surface, `/agy/{wake,activity}`, `/_internal/user-sub`.
- `wrangler.jsonc`, `wrangler.prod.jsonc`, `scripts/render-wrangler.mjs`, `.github/workflows/deploy-dev.yml`: combined `// SERVICES_SLOT`, `HERMES_KANBAN_HOSTNAME`, secrets-only CI wiring.
- Tests: `tests/devsandbox.test.ts`, `tests/render-wrangler.test.mjs`, `tests/hub-relay-mcp.test.ts`.

### 3. Live Dev Verification
- Confirm Cloudflare WAF rules on `<AF_HOSTNAME>` permit `POST /__af/agy/*` and HTTP/WS on `/agy-hub/*`.
- Deploy `dev-agent-flare` → set `AF_AGENT_FLARE_WORKER` secret on `dev-cf-dev-sandbox` → deploy `dev-cf-dev-sandbox`.
- Run `scripts/smoke-agy-hub-dev.mjs` and re-run `scripts/smoke-code-dev.mjs`.
