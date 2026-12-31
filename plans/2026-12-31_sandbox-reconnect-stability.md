# Sandbox Reconnect Stability Plan

Date: 2026-12-31
Target repos:
- `/workspace/projects/agent-flare/dev-cf-dev-sandbox` (`fix/sandbox-reconnect-stability` / `main`)
- `/workspace/projects/agent-flare/dev-agent-flare` (`fix/sandbox-reconnect-stability` / `main`)

## Context & Root Causes (from 2026-12-30 prod logs)
1. **DO restarts resetting in-memory readiness flags + `ensureCodeServer()` lock stampede:**
   - On `DevSandbox` restart, `codeEnsured` and `hubEnsured` reset to `false` even though the container (`code-server` on `:3000`, `agy --hub` relay on `:4401`) is still running.
   - In `proxyCode()`, every concurrent request queued sequentially behind `ensureCodeServer()`'s `exclusive()` lock without re-checking readiness inside the lock, triggering 3–6 back-to-back `syncAiModels()` (`GET /v1/models`) runs and 1.5–4.6s stalls during VS Code reconnects.
   - In `proxyAgyHub()`, `!this.hubEnsured` immediately returned `503 { state: "asleep" }` even while `agy --hub` remained alive, causing thousands of spurious `503`s.
2. **Transient SQLite lock triggering `kill_prefix '/opt/code-server/'`:**
   - `state_needs_fix` in `ensureCodeServer()` caught all exceptions as `"1"`, risking unnecessary `code-server` restarts on transient locks.
3. **Parked iframe WebSocket & probe 503 storms:**
   - `code-watchdog.ts` only wrapped `window.WebSocket` on the top-level document, leaving `/proxy/<port>/` extension webview iframes hammering `connect-websocket` (`no-cors` `fetch()` probes) and `LanguageServerService/*` with `503`s while parked.
4. **Observability gap on `agent-flare` & silent `DevSandbox` lifecycle:**
   - `agent-flare/wrangler.example.jsonc` lacked `"observability": { "enabled": true }`.
   - `DevSandbox` did not log isolate resumes (`do.resume`), snapshot completions (`save.ok`), or fast-recovery outcomes.

## Design Decision: Keep Regular Scheduled Checkpoints (No Deferral)
Checkpoint deferral logic (`UI_ACTIVE_DEFER_MS` / `CHECKPOINT_MAX_DEFER_MS` / `shouldCheckpoint()`) was initially prototyped, then removed after live dev soak tests showed regular scheduled checkpoints completed in ~3.9–4.5s with zero reloads, zero WebSocket closes, and zero `5xx`/`503`s across both VS Code and `/agy-hub/`. Production stays at the default 15-minute regular checkpoint interval.

## Shipped Changes

### 1. `dev-cf-dev-sandbox`
- `src/schedule.ts`:
  - Export `checkpointIntervalMs(value)` (default `CHECKPOINT_INTERVAL_MS = 15 * MINUTE`, clamped to a 1-minute minimum).
- `src/index.ts`:
  - Add optional `CHECKPOINT_INTERVAL_MINUTES` env var (unset in `wrangler.jsonc` and `wrangler.prod.jsonc`, defaulting to 15m).
  - Add `private codeConfigDirty = false;`; set when `codeHostname` or `antigravityAllowed` changes and clear on `boot()` / successful `ensureCodeServer()`.
  - Log `{"event":"do.resume","codeRunning":...,"hubRunning":...,"parked":...}` inside `constructor()` when `container?.running` is true.
  - Re-check `if (!force && this.ctx.container?.running && this.codeEnsured && !this.codeConfigDirty) return;` inside `ensureCodeServer(force = false)`'s `exclusive()` block.
  - Harden `state_needs_fix` SQLite check with `timeout=2.0` and treat `OperationalError` containing `"locked"` or `"busy"` as `"0"`.
  - Call `ensureCodeServer(true)` in `codeWake()`.
  - Fast-path DO restart recovery in `proxyCode()` via `getTcpPort(3000).fetch()` when `running && s.codeRunning && !this.codeEnsured && !this.codeConfigDirty`, logging `code.fast_recover` on success and falling back to `ensureCodeServer(true)` (retrying only `GET`/`HEAD`/WS upgrades) on error.
  - Fast-path DO restart recovery in `proxyAgyHub()` via `getTcpPort(4401).fetch()` when `running && s.hubRunning && !this.hubEnsured`, logging `hub.fast_recover` on success and returning `503 { state: "asleep" }` on error.
  - Log `proxy.code_error` / `proxy.hub_error` on proxy fetch failures.
  - Log `{"event":"save.ok","reason":...,"durationMs":...}` in `save(reason)`.
  - Keep regular scheduled checkpoints in `alarm()` using `checkpointIntervalMs(this.env.CHECKPOINT_INTERVAL_MINUTES)`.
- Tests:
  - `tests/schedule.test.ts`: unit tests for `checkpointIntervalMs()`.
  - `tests/devsandbox.test.ts`: tests for lock-stampede prevention, `proxyCode()` fast recovery & fallback, `proxyAgyHub()` fast recovery & `503` fallback, and SQLite lock handling.

### 2. `dev-agent-flare`
- `src/code-watchdog.ts`:
  - Set `window.__afSandboxParked = true` and `postMessage({ type: "af-sandbox-parked", parked: true }, window.location.origin)` to child iframes in `enterPlannedStop()`.
  - Respond to same-origin `af-sandbox-parked-query` messages with current `plannedStop` state.
- `src/code-proxy-rewrite.ts`:
  - In `buildCodeProxyShimScript()`, track active same-origin WebSockets, listen for same-origin `af-sandbox-parked` messages, check `window.top.__afSandboxParked`, and when parked close open sockets and suppress same-origin proxied `WebSocket`, `fetch()` (never-resolving Promise), `XMLHttpRequest` (`open` + `send`), `EventSource`, and `navigator.sendBeacon` probes.
  - Keep `/proxy/<port>/` HTML free of `/__af/code/watchdog.js`.
- `wrangler.example.jsonc`:
  - Add `"observability": { "enabled": true },`.
- Tests:
  - `tests/worker/code-proxy-rewrite.test.ts`: test parking via `window.top.__afSandboxParked` and same-origin `af-sandbox-parked` messages, cross-origin rejection, and suppression of parked `fetch`, `XMLHttpRequest`, `EventSource`, and `navigator.sendBeacon`.

## Verification
- Unit tests & checks:
  - `dev-cf-dev-sandbox`: `npm test && npm run check`
  - `dev-agent-flare`: `npm test && node scripts/check-deploy.mjs wrangler.example.jsonc --prod`
- Live dev E2E verification (with temporary 5m dev checkpoint interval, reverted prior to prod PR):
  - Standalone parked-iframe test: `0` `/proxy/` `503`s and `0` WS attempts over 15s post-park.
  - 25-minute dual-platform soak (VS Code + Hermes `/agy-hub/`): `0` reloads, `0` dialogs, `0` `reconnection=true`, `0` WS closes, `0` `503`s across `45` `do.resume` recycles and `4` regular checkpoints.
  - 6.5-minute walk-away idle test + UI chip `Save & Stop`: `0` reloads, `0` WS closes, `0` `503`s across `4` `do.resume` recycles and `save.ok` (`checkpoint`, `4,547ms`); clicking `Sandbox: Idle 6m · sleeps in 53m` → `Save & Stop` parked cleanly (`user-stop`, `3,046ms`) with `0` post-park `/proxy/` or `/agy-hub/` `503`s.
