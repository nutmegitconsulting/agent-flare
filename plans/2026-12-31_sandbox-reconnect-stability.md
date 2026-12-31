# Sandbox Reconnect Stability Plan

Date: 2026-12-31
Target repos (dev only):
- `/workspace/projects/agent-flare/dev-cf-dev-sandbox` (`fix/sandbox-reconnect-stability`)
- `/workspace/projects/agent-flare/dev-agent-flare` (`fix/sandbox-reconnect-stability`)

## Context & Root Causes (from 2026-12-30 prod logs)
1. **DO restarts resetting in-memory readiness flags + `ensureCodeServer()` lock stampede:**
   - On `DevSandbox` restart, `codeEnsured` and `hubEnsured` reset to `false` even though the container (`code-server` on `:3000`, `agy --hub` relay on `:4401`) is still running.
   - In `proxyCode()`, every concurrent request queued sequentially behind `ensureCodeServer()`'s `exclusive()` lock without re-checking readiness inside the lock, triggering 3–6 back-to-back `syncAiModels()` (`GET /v1/models`) runs and 1.5–4.6s stalls during VS Code reconnects.
   - In `proxyAgyHub()`, `!this.hubEnsured` immediately returned `503 { state: "asleep" }` even while `agy --hub` remained alive, causing thousands of spurious `503`s.
2. **15-minute `save()` checkpoints during active UI work:**
   - `inUse()` only tracked `/exec`, `/home`, and `/pty` shells, so `alarm()` ran blocking `snapshotContainer()` saves mid-session (~8–15s), stalling reloads and overlapping active AI completions.
3. **Transient SQLite lock triggering `kill_prefix '/opt/code-server/'`:**
   - `state_needs_fix` in `ensureCodeServer()` caught all exceptions as `"1"`, risking unnecessary `code-server` restarts on transient locks.
4. **Parked iframe WebSocket 503 storms:**
   - `code-watchdog.ts` only wrapped `window.WebSocket` on the top-level document, leaving `/proxy/<port>/` extension webview iframes hammering `connect-websocket` with `503`s while parked.
5. **Observability gap on `agent-flare`:**
   - `agent-flare/wrangler.example.jsonc` lacked `"observability": { "enabled": true }`.

## Changes

### 1. `dev-cf-dev-sandbox`
- `src/schedule.ts`:
  - Export `UI_ACTIVE_DEFER_MS = 2 * MINUTE`, `CHECKPOINT_MAX_DEFER_MS = 60 * MINUTE`, and `shouldCheckpoint(now, savedAt, lastUiTrafficAt, inUse, changed)`.
- `src/index.ts`:
  - Add `private codeConfigDirty = false;` and `private lastProxyTraffic = 0;`.
  - Log `do.resume` inside `constructor()` when `container?.running` is true.
  - Reset `codeConfigDirty` in `boot()` and set it in `fetch()` when `codeHostname` or `antigravityAllowed` changes.
  - Re-check `if (!force && this.ctx.container?.running && this.codeEnsured && !this.codeConfigDirty) return;` inside `ensureCodeServer(force = false)`'s `exclusive()` block, and clear `codeConfigDirty = false` on success.
  - Harden `state_needs_fix` SQLite check with `timeout=2.0` and treat `OperationalError` containing `"locked"` or `"busy"` as `"0"`.
  - Call `ensureCodeServer(true)` in `codeWake()`.
  - Fast-path DO restart recovery in `proxyCode()` via `getTcpPort(3000).fetch()` when `running && s.codeRunning && !this.codeEnsured && !this.codeConfigDirty`, logging `code.fast_recover` on success and falling back to `ensureCodeServer(true)` (retrying only `GET`/`HEAD`/WS upgrades) on error.
  - Fast-path DO restart recovery in `proxyAgyHub()` via `getTcpPort(4401).fetch()` when `running && s.hubRunning && !this.hubEnsured`, logging `hub.fast_recover` on success and returning `503 { state: "asleep" }` on error.
  - Log `save.ok` with `reason` and `durationMs` in `save(reason)`.
  - Use `shouldCheckpoint()` in `alarm()` with `lastUiTrafficAt` computed from `Math.max(this.lastProxyTraffic, lastCodeActivity)` (without writing `lastProxyTraffic` to storage).
- Tests:
  - `tests/schedule.test.ts`: unit tests for `shouldCheckpoint()`.
  - `tests/devsandbox.test.ts`: tests for lock-stampede prevention, `proxyCode()` fast recovery & fallback, `proxyAgyHub()` fast recovery & 503 fallback, checkpoint deferral with active proxy traffic, and SQLite lock handling.

### 2. `dev-agent-flare`
- `src/code-watchdog.ts`:
  - Set `window.__afSandboxParked = true` and `postMessage({ type: "af-sandbox-parked", parked: true }, window.location.origin)` to child iframes in `enterPlannedStop()`.
  - Respond to same-origin `af-sandbox-parked-query` messages with current `plannedStop` state.
- `src/code-proxy-rewrite.ts`:
  - In `buildCodeProxyShimScript()`, track active same-origin WebSockets, listen for same-origin `af-sandbox-parked` messages, check `window.top.__afSandboxParked`, close open sockets on park, and return a closed stub from `PatchedWS` while parked.
  - Keep `/proxy/<port>/` HTML free of `/__af/code/watchdog.js`.
- `wrangler.example.jsonc`:
  - Add `"observability": { "enabled": true },`.
- Tests:
  - `tests/worker/code-proxy-rewrite.test.ts`: test parking via `window.top.__afSandboxParked` and same-origin `af-sandbox-parked` message, and verify cross-origin messages are ignored.

## Verification
- `dev-cf-dev-sandbox`: `npm test && npm run check`
- `dev-agent-flare`: `npm test && node scripts/check-deploy.mjs wrangler.example.jsonc --prod`
- Commit on `fix/sandbox-reconnect-stability`, fast-forward merge to dev `main`, push to dev `origin` forks, and verify both `Deploy dev` GitHub Actions workflows succeed.
