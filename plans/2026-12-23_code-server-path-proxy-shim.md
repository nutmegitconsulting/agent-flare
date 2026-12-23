# Plan: Zero-Hostname Path-Based Port Proxying for `code-server`

**Date:** 2026-12-23  
**Status:** Active (supersedes `2026-12-23_code-server-port-subdomains.md`)  
**Scope:** `dev-cf-dev-sandbox` and `dev-agent-flare`

## Goal
Keep all `code-server` forwarded ports (including Google Antigravity `agy --hub`) strictly on the existing `<CODE_HOSTNAME>` hostname (`/proxy/<port>/...`):

- **Zero new DNS records** (no `*.nutmegit.com` or `*.code.nutmegit.com` wildcards)
- **Zero new hostnames** or Worker wildcard routes
- **Full existing Cloudflare Access & Business WAF protection**
- **No `af_code_proxy` cookie** required

## Design

### `cf-dev-sandbox`
- Remove `parseProxyPort`, `proxyCodePort()`, and `X-Sandbox-Surface: code-port`.
- In `ensureCodeServer()`:
  - Keep `export AGY_ALLOWED_DOMAINS="<CODE_HOSTNAME>"` so Antigravity accepts `postMessage` from the workbench origin.
  - Emit `unset VSCODE_PROXY_URI` so `code-server` resolves forwarded local ports to `/proxy/<port>/...` on `<CODE_HOSTNAME>`.
  - Detect stale `VSCODE_PROXY_URI=` in `/proc/<pid>/environ` via `code_has_env_prefix()` and restart `code-server` once automatically.

### `agent-flare`
- Remove wildcard Worker route rendering (`wrangler.example.jsonc`, `scripts/render-wrangler.mjs`).
- Remove `src/code-proxy-auth.ts` and `tests/worker/code-proxy-auth.test.ts`.
- Add `src/code-proxy-rewrite.ts`:
  - `parseCodeProxyPath()`: matches `/proxy/<port>/...`, blocks port `3000` and ports outside `1024..65535` (HTTP 400).
  - `appendFrameAncestors()`: appends `https://<CODE_HOSTNAME>` to `frame-ancestors` CSP directives.
  - `rewriteProxyLocation()`: keeps root-relative and same-origin `Location` redirects inside `/proxy/<port>`.
  - `rewriteProxyHtml()`: rewrites root-relative `href`/`src`/`action` attributes and injects the runtime JS shim inside `<head>` (preserving CSP nonces).
  - `rewriteProxyCss()`: rewrites root-relative `url(/...)` references.
  - `buildCodeProxyShimScript()`: intercepts `fetch`, `Request`, `XMLHttpRequest.open`, `WebSocket`, `EventSource`, `Worker`, `SharedWorker`, `Audio`, `navigator.sendBeacon`, `Element.prototype.setAttribute`, and `src`/`href` setters so root-relative and same-origin requests stay inside `/proxy/<port>` while leaving external origins, `data:`, `blob:`, `/proxy/`, `/absproxy/`, and `/__af/` untouched.
- In `src/index.ts`:
  - Export `app.fetch` directly (no wildcard hostname dispatch).
  - Never wake a parked sandbox from `/proxy/<port>/` (`X-Sandbox-May-Start: 0`).
  - Never inject `watchdog.js` on `/proxy/<port>/`.
