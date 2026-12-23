# Plan: Subdomain-Per-Port Proxying for `code-dev.hermes-test.app` (Option 1)

**Date:** 2026-12-23  
**Status:** Draft — for review (not yet implemented)  
**Scope:** `dev-agent-flare` and `dev-cf-dev-sandbox` (dev environment `code-dev.hermes-test.app` first; upstream promotion later via reviewed PRs)

## Goal & Root Cause Summary

`Google.google-antigravity` (`1.14.0`) downloads and starts `/root/.gemini/bin/agy` (`v1.6.2`) cleanly inside the dev sandbox (`[HUB STDOUT] Antigravity server is running.`), and outbound HTTPS to Google endpoints works. It fails to render inside `code-dev.hermes-test.app` because:

1. `code-server` is started without `--proxy-domain` or `VSCODE_PROXY_URI`, so `vscode.env.asExternalUri(...)` resolves forwarded local ports to **path-based** URLs:
   ```text
   https://code-dev.hermes-test.app/proxy/40575/?extensionView=true&...
   ```
2. `agy --hub` assumes it owns the **origin root** (`/`):
   - Its HTML loads root-relative assets (`/jetbox.css?v=4374f81b`, `/compiled_tailwind.css?v=b96895ba`, `/prism_bundle.js?v=87de4f69`, `/main.js?v=fe6c0217`). All four request `https://code-dev.hermes-test.app/<asset>` and return **HTTP 404** (while `/proxy/40575/main.js` is HTTP 200, 15.8 MB).
   - `main.js` also hardcodes `window.location.origin` / `window.location.host` for Connect-RPC base URLs and WebSockets (e.g., `baseUrl: a.baseUrl || window.location.origin`, `xqe() { return window.location.origin }`, `new WebSocket(\`${proto}//${window.location.host}${adb("/voice/ws", ...)}\`)`), which strips `/proxy/<port>/`.
   - As a result, `jetski-frame` never completes its handshake, `[Antigravity] Connection attempt 1/15` through `15/15` fail, and VS Code shows **"Couldn't load this view"**.
3. **Secondary issue found:** `injectCodeWatchdog()` in `dev-agent-flare/src/index.ts` runs unconditionally on every `GET` HTML navigation (`Accept: text/html`, `Sec-Fetch-Mode: navigate`), including `/proxy/<port>/` inside `jetski-frame`.

### Why Option 1 (`https://<port>-code-dev.hermes-test.app`)

- Gives **every** extension that spawns a local HTTP/WebSocket server — and any dev server run in the terminal (Vite, Next.js, FastAPI, Jupyter, Storybook) — its own isolated origin automatically, with no per-extension rewrite rules.
- Uses a **3-level hyphenated hostname** (`40575-code-dev.hermes-test.app`, matching `*.hermes-test.app`), which works on Cloudflare's free **Universal SSL** without paying for Advanced Certificate Manager (`40575.code-dev.hermes-test.app` would be 4 levels deep and fail Universal SSL).
- Because `code-server`'s built-in `--proxy-domain` parser only handles dot-separated `<port>.<domain>`, we set `VSCODE_PROXY_URI="https://{{port}}-code-dev.hermes-test.app"` and let the existing `dev-agent-flare` Worker parse the hyphenated hostname and forward traffic to the user's sandbox port.

---

## Infrastructure, DNS & Routing Changes (Cloudflare `hermes-test.app`)

1. **Wildcard DNS record:**
   - Add `AAAA *.hermes-test.app -> 100::` (`proxied: true`).
   - Existing exact DNS records (`agents-dev.hermes-test.app`, `code-dev.hermes-test.app`, `aigw.hermes-test.app`, `hermes-cfmssp.hermes-test.app`, `hermes-cshipley.hermes-test.app`, `hermes-test-user-5.hermes-test.app`, MX/TXT records) keep exact precedence.
2. **Worker route:**
   - Cloudflare Workers Routes do **not** support partial-label wildcards such as `*-code-dev.hermes-test.app/*`.
   - Attach wildcard route `*.hermes-test.app/*` (rendered from the parent zone of `AF_CODE_HOSTNAME`) to `agent-flare-dev` in `wrangler.example.jsonc` / `scripts/render-wrangler.mjs` (keep all configuration in `${{ secrets.* }}`, never `${{ vars.* }}`).
3. **Top-level hostname dispatch in `dev-agent-flare/src/index.ts` (BEFORE `verifyAccessJwt`):**
   - Exact `CODE_HOSTNAME`, exact `AF_HOSTNAME`, or `localhost`/`127.0.0.1`: run normal Cloudflare Access JWT verification and the Hono app.
   - Matches `^(\d{4,5})-<CODE_HOSTNAME>$` with integer port in `1024..65535` and `port !== 3000`: authenticate via the Worker-signed same-site `af_code_proxy` cookie (below), and forward HTTP and WebSocket upgrades to `DEV_SANDBOX` with:
     - `X-Sandbox-Key: sandboxKeyFor(sub)` (derived exclusively from verified cookie `sub`)
     - `X-Sandbox-Surface: code-port`
     - `X-Sandbox-Port: <port>`
     - `X-Sandbox-May-Start: 0` (never wake a parked sandbox from an iframe/preview request)
   - Any other hostname on `*.hermes-test.app` (e.g., `aigw.hermes-test.app`, `hermes-cfmssp.hermes-test.app`, `hermes-cshipley.hermes-test.app`, `hermes-test-user-5.hermes-test.app`): immediately `return fetch(request)` (transparent pass-through to origin).
4. **Cloudflare Access placement:**
   - Do **not** place Cloudflare Access in front of `*.hermes-test.app`.
   - Keep Cloudflare Access strictly on `agents-dev.hermes-test.app` and `code-dev.hermes-test.app` as today so cross-origin iframes on ephemeral ports never hit Access's unframeable 302 login redirect.

---

## Authentication & Security (`af_code_proxy` Same-Site Cookie)

1. Add `dev-agent-flare/src/code-proxy-auth.ts`:
   - Derive a dedicated HMAC-SHA256 signing key from `MASTER_KEY` via HKDF (`info: "code-proxy-session:v1"`).
   - Provide `signCodeProxyCookie({ sub, codeHost, exp }, masterKey)` and `verifyCodeProxyCookie(cookieHeader, expectedCodeHost, masterKey)` using Web Crypto `crypto.subtle.sign` / `crypto.subtle.verify`.
2. **Minting the cookie:**
   - On every authenticated top-level `CODE_HOSTNAME` document response, set:
     ```text
     Set-Cookie: af_code_proxy=<payload>.<sig>; Domain=.<parent-domain>; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=<seconds>
     ```
   - Payload: `{ sub, codeHost, exp }` where `exp = Math.min(accessJwtExp, now + 8 * 3600)`.
   - `SameSite=Lax` works across `code-dev.hermes-test.app` and `40575-code-dev.hermes-test.app` because both share the eTLD+1 site `hermes-test.app` (first-party across iframes, `fetch()`, and WebSockets), while still blocking cross-site CSRF from external origins.
3. **Hardening & isolation:**
   - Strip `af_code_proxy` (alongside `CF_Authorization`) in `forProxy()` so sandbox processes never receive the cookie.
   - Reject missing, expired, tampered, or wrong-`codeHost` requests to `<port>-<CODE_HOSTNAME>` with HTTP `401`.
   - Never serve `/__af/*`, admin routes, or Hermes on `<port>-<CODE_HOSTNAME>`.
   - Reject ports outside `1024..65535` or equal to `3000` (`code-server` itself) to prevent loopback self-proxying.
   - Note: `code-dev` Playwright smoke test uses service-token auth headers on `code-dev.hermes-test.app`; because `Set-Cookie` is issued on document navigation, the browser context automatically carries `af_code_proxy` to `<port>-code-dev.hermes-test.app` without leaking Cloudflare Access service-token headers.

---

## CSP, `postMessage`, and Watchdog Changes

### `dev-cf-dev-sandbox`
1. `scripts/render-wrangler.mjs`, `wrangler.jsonc`, and `wrangler.prod.jsonc`:
   - Add optional `CODE_HOSTNAME` var (populated from `${{ secrets.AF_CODE_HOSTNAME }}` in GitHub Actions workflows).
2. `src/index.ts`:
   - In `ensureCodeServer()`, when `CODE_HOSTNAME` is configured:
     - Export `VSCODE_PROXY_URI="https://{{port}}-${codeHost}"` so `vscode.env.asExternalUri(...)` generates hyphenated subdomain URLs.
     - Export `AGY_ALLOWED_DOMAINS="${codeHost}"` so Antigravity's `bridge.js` / `main.js` `isAllowedExtensionOrigin()` accepts `postMessage` from `https://code-dev.hermes-test.app`.
     - Restart `code-server` once if its `/proc/<pid>/environ` lacks the expected `VSCODE_PROXY_URI` or `AGY_ALLOWED_DOMAINS` (no `/reset`, no Dockerfile edit required).
   - In `DevSandbox.fetch()`:
     - Handle `X-Sandbox-Surface: code-port` with `X-Sandbox-Port`:
       - Validate integer port in `1024..65535` and `!== 3000` (400 otherwise).
       - Enforce `wakeBlockReason(running, Boolean(s.parked), request.headers.get("X-Sandbox-May-Start"))` so parked sandboxes return 503 instead of waking.
       - Forward HTTP and WebSocket upgrades to `container.getTcpPort(port).fetch(...)` (rewriting `https:` -> `http:`).

### `dev-agent-flare`
1. `src/index.ts`:
   - On `code-port` responses, if the `Content-Security-Policy` header contains a `frame-ancestors` directive that does not already include `https://${CODE_HOSTNAME}`, append `https://${CODE_HOSTNAME}` so `agy --hub`'s strict `frame-ancestors 'self' http://localhost:* ...` allows embedding inside `code-dev.hermes-test.app`.
   - Restrict `injectCodeWatchdog()` on `CODE_HOSTNAME` to skip `/proxy/` and `/absproxy/` paths (inject only on top-level workbench HTML), and never inject it on `code-port` hostnames.

---

## Verification Plan

1. **Unit tests — `dev-agent-flare`:**
   - `code-proxy-auth`: sign/verify round-trip, expired token rejection, tampered signature/payload rejection, `codeHost` mismatch rejection.
   - Routing: `<port>-<CODE_HOSTNAME>` parsing, invalid port & port `3000` rejection, transparent `fetch(request)` pass-through for `aigw.hermes-test.app` and `hermes-*.hermes-test.app`, `X-Sandbox-May-Start: 0`, `frame-ancestors` CSP rewrite, `af_code_proxy` cookie stripping in `forProxy()`, watchdog skipped on `/proxy/` and `/absproxy/` and `code-port`.
2. **Unit tests — `dev-cf-dev-sandbox`:**
   - `code-port` routing, port range validation & port `3000` rejection, `X-Sandbox-May-Start: 0` parked handling.
   - `ensureCodeServer()` exports `VSCODE_PROXY_URI` and `AGY_ALLOWED_DOMAINS` and checks `/proc/<pid>/environ` for restart.
   - `render-wrangler.mjs` renders optional `CODE_HOSTNAME`.
3. **Live verification (after deploying via GitHub Actions `Deploy dev`):**
   - Extend `scripts/smoke-code-dev.mjs` to click the Antigravity Activity Bar icon and verify:
     - `jetski-frame` loads `https://<port>-code-dev.hermes-test.app/...`.
     - Zero 404s for `main.js`, `jetbox.css`, `compiled_tailwind.css`, `prism_bundle.js`.
     - No "Couldn't load this view" error and no watchdog CSP violation inside `jetski-frame`.
     - Antigravity sign-in UI renders cleanly.
   - Confirm unrelated `*.hermes-test.app` hosts (`aigw.hermes-test.app`, tunnel hostnames) continue responding normally.
   - Manual end-to-end check of Google OOB sign-in (`ANTIGRAVITY_REMOTE_OOB_AUTH=1`) once the UI renders.

---

## Rollout Checklist

- [ ] Review and approve this plan (including wildcard DNS `AAAA *.hermes-test.app -> 100::` and `*.hermes-test.app/*` route pass-through).
- [ ] Implement `dev-cf-dev-sandbox` changes + tests and deploy via CI/CD (`Deploy dev`).
- [ ] Add `AAAA *.hermes-test.app -> 100::` (proxied) DNS record.
- [ ] Implement `dev-agent-flare` changes + tests and deploy via CI/CD (`Deploy dev`).
- [ ] Run Playwright `scripts/smoke-code-dev.mjs` and verify Google Antigravity sign-in UI + OOB auth flow.
- [ ] Promote to upstream `cf-dev-sandbox` and `agent-flare` via reviewed PRs.
