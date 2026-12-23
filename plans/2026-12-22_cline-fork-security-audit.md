# Security Audit & Pinned Fork Plan: Cline in `cf-dev-sandbox`

> **Goal:** Vet, harden, and reproducibly build a pinned fork of `cline/cline` before installing it into `openvscode-server` inside `cf-dev-sandbox`, using the **Cloudflare Security Audit skill** and **local Inkling 2 Mini**.

---

## 1. Fork & Pin Strategy

1. **Create an org fork:** Fork `cline/cline` → `nutmegitconsulting/cline`.
2. **Pick a release tag to audit:** Select a stable upstream release tag (e.g., `vX.Y.Z`), record its exact commit SHA, and cut an audit branch `audit/vX.Y.Z` (never track `main` floating).
3. **Zero prebuilt binaries:** Never install from Open VSX (`--install-extension saoudrizwan.claude-dev`). Instead, build the `.vsix` **from source** in GitHub Actions from the audited commit SHA, record its SHA-256 digest, and bake that exact `.vsix` into `dev-cf-dev-sandbox/Dockerfile`.

---

## 2. Automated + AI-Assisted Security Audit (Cloudflare Security Audit Skill + Inkling 2 Mini)

Run the audit inside an isolated sandbox checkout of `nutmegitconsulting/cline` at the pinned commit, feeding targeted slices to **Inkling 2 Mini** via the **Cloudflare Security Audit skill** so the model stays focused and thorough rather than skimming a huge monorepo.

### Pass A — Supply Chain & Build Hygiene (Deterministic Checks First)
- Inspect `package.json` (root + `webview-ui/`) for `preinstall` / `install` / `postinstall` / `prepare` lifecycle scripts.
- Run `npm audit --audit-level=high` and check lockfile integrity (`package-lock.json` / `pnpm-lock.yaml`) for unexpected git/URL/tarball dependencies.
- Enumerate all runtime network libraries (`axios`, `node-fetch`, `undici`, `posthog-node`, `ws`, `@anthropic-ai/sdk`, `openai`, etc.).

### Pass B — Outbound Network & Exfiltration Audit (Inkling 2 Mini + CF Security Audit Skill)
Prompt the audit skill to inspect every outbound HTTP/WS/telemetry call:
- **Telemetry & analytics:** Locate all PostHog / Sentry / analytics endpoints (`src/services/telemetry/**`, `webview-ui/**`). Verify whether `telemetryOptOut` + VS Code's `telemetry.telemetryLevel: "off"` completely silence *all* outbound calls (including any "telemetry disabled" heartbeat).
- **Cline Cloud / Auth / Update checks:** Identify all hardcoded domains (`cline.bot`, `api.cline.bot`, GitHub release checks, remote config fetches) and confirm they are inert when using the OpenAI-Compatible provider.
- **Webview CSP & external assets:** Audit `Content-Security-Policy` in the VS Code webview provider to ensure no third-party scripts, fonts, or tracking pixels are loaded.

### Pass C — File, Secret & Environment Boundaries
- **Sensitive file access:** Check how `.clineignore` and file-read/search tools handle `.env`, `.secrets`, `~/.ssh`, `/etc`, and symlinks escaping `/workspace`.
- **Child process env:** Verify what environment variables are passed when Cline executes terminal commands or spawns MCP servers. (In `cf-dev-sandbox`, no real AI API keys exist in the container, but verify no unintended leakage of proxy/container internals.)
- **Storage:** Check what Cline writes to VS Code `globalState`, `secretStorage`, and `~/.cline/` (ensure no sensitive workspace data is synced externally).

### Pass D — Agentic Execution & Prompt-Injection Defenses
- **Auto-approve defaults:** Verify file edits, shell commands, browser actions, and MCP tool calls default to **manual approval** (human-in-the-loop).
- **Command execution:** Audit how commands are passed to the VS Code terminal / shell (quoting, chained commands, background execution, approval bypasses).
- **Workspace config injection:** Audit `.clinerules` / `.cursorrules` / workspace settings handling so a malicious repo cloned into `/workspace` cannot silently enable auto-approve, change the API base URL away from `https://cf-aig-proxy.dev/v1`, or register MCP servers without explicit user consent.
- **MCP surface:** Review how MCP servers are configured and whether MCP can be disabled or allowlisted by default in our fork.

---

## 3. Audit Triage & Fork Hardening

Create a lightweight hardening commit on top of the audited tag (`nutmegitconsulting/cline` branch `hardened/vX.Y.Z`) for any findings:

- **Hard-disable telemetry** (no-op telemetry sink in our fork so telemetry cannot be accidentally re-enabled).
- **Lock or default provider** to OpenAI-Compatible → `https://cf-aig-proxy.dev/v1` with `sandbox-proxy` (and optionally hide Cline Cloud login/signup UI so users can't accidentally send code to Cline's hosted servers).
- **Disable unapproved MCP auto-install / marketplace** (optional, depending on team policy).
- **Document all findings** in `plans/YYYY-MM-DD_cline-audit-report-vX.Y.Z.md` with severity (Critical / High / Medium / Low) and resolution.

---

## 4. Reproducible Build & Sandbox Integration

1. **Build `.vsix` in CI (`nutmegitconsulting/cline`):**
   - GitHub Actions workflow triggered manually on a tagged/audited commit (`vX.Y.Z-af.1`).
   - Runs `npm ci --ignore-scripts` (or audited scripts only), builds the `.vsix`, publishes it as a GitHub Release asset with a `SHA256SUMS` file.
   - All workflow config uses **GitHub Secrets only** (never GitHub Variables).
2. **Bake into `dev-cf-dev-sandbox/Dockerfile`:**
   - Download the pinned `.vsix` from the fork release, verify `sha256sum -c`, and install via `/opt/openvscode-server/bin/openvscode-server --install-extension /tmp/cline.vsix`.
   - Set in `/root/.openvscode-server/data/Machine/settings.json`:
     - `"telemetry.telemetryLevel": "off"`
     - `"extensions.autoUpdate": false`
     - `"extensions.autoCheckUpdates": false`
   - Seed Cline's initial config pointing at `https://cf-aig-proxy.dev/v1` (`sandbox-proxy`) with telemetry off.
3. **Verify in Live Dev (Playwright + Network Check):**
   - Extend `scripts/smoke-code-dev.mjs` to verify Cline activates cleanly in `code-dev`, uses `https://cf-aig-proxy.dev/v1`, and makes **zero** unexpected outbound calls to `cline.bot` / PostHog.

---

## 5. Ongoing Upgrade Cadence

When upgrading to a newer upstream Cline release:
1. Fetch upstream tag into `nutmegitconsulting/cline`.
2. Run the **Cloudflare Security Audit skill + Inkling 2 Mini** against `git diff <old-tag>..<new-tag>` (fast, diff-scoped audit!).
3. Rebase the small hardening patch, tag `vNEW-af.1`, rebuild `.vsix`, update the pinned version + SHA-256 in `dev-cf-dev-sandbox/Dockerfile`, and verify in dev before promoting to prod.
