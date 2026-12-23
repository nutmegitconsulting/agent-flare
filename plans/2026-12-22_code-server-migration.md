# Plan: Migrate Dev Sandbox from OpenVSCode-Server to `coder/code-server` v4.151.0 with Native Copilot Custom Endpoints, Google Antigravity, Dark Theme, and Extended `af-sandbox-ttl`

Date: 2026-12-22

## Architecture Decisions (Verified Against Upstream Sources)
1. **No external Copilot VSIX needed**: `microsoft/vscode-copilot-chat` was archived on 2026-05-20 and merged into `microsoft/vscode` (`extensions/copilot`). Official `coder/code-server` **`v4.151.0`** (VS Code **`1.151.0`**) already bundles `GitHub.copilot-chat` (`v0.79.0`) at `/opt/code-server/lib/vscode/extensions/copilot/`, ships `defaultChatAgent` + `trustedExtensionAuthAccess` in `lib/vscode/product.json`, enables proposed APIs unconditionally (`patches/proposed-api.diff`), and stores user data on disk at `<user-data-dir>/User/` (`patches/local-storage.diff`). This gives us VS Code native Chat + Agent Mode + Custom Endpoints (`chatLanguageModels.json`) + optional GitHub Copilot sign-in out of the box while keeping `code-server`'s Open VSX default gallery.
2. **Google Antigravity extension**: `Google.google-antigravity` (`1.14.0`, universal, `engines.vscode: ^1.80.0`) is published on Open VSX and installs via `code-server --extensions-dir /root/.local/share/code-server/extensions --install-extension Google.google-antigravity`.
3. **Dynamic `/v1/models` sync into `chatLanguageModels.json`**: Verified in `microsoft/vscode`'s `CustomEndpointBYOKModelProvider` (`customEndpointProvider.ts`) and `AbstractOpenAICompatibleLMProvider`: setting a group-level `url` yields 0 models because `resolveModelCapabilities()` returns `undefined`. Models MUST be declared in each group's `models: [...]` array. Therefore, a shared sync function (invoked both before `code-server` starts and inside `af-sandbox-ttl` on startup / every 15m / on-demand via QuickPick) queries:
   - `GET https://${AI_PROXY_HOSTNAME || "cf-aig-proxy.dev"}/v1/models` (Cloudflare AI Gateway proxy -> `AiProxyGateway` -> `dev-cf-ai-proxy`)
   - `GET http://local-inference.internal/v1/models` (Internal AI over Workers VPC, fail-soft if unbound/unreachable)
   and merges two managed provider groups (`"Cloudflare AI Gateway"` and `"Internal AI"`) into `/root/.local/share/code-server/User/chatLanguageModels.json` while preserving any user-added custom groups. Each discovered model entry uses `apiType: "chat-completions"`, `toolCalling: true`, `streaming: true`, `vision: true`, `url: "<base>/v1/chat/completions"`, `maxInputTokens` derived from `context_length` (clamped sensibly, default `128000`), `maxOutputTokens: 16384`, and group `apiKey: "sandbox-proxy"`.
4. **Zero-data-loss migration & CI/CD-only dev deploys**:
   - Rip out all `openvscode-server` code and compatibility layers from `dev-cf-dev-sandbox` and `dev-agent-flare`.
   - Preserve existing user sandbox snapshots (no `/reset` required): `ensureCodeServer()` detects legacy snapshots, stops/removes `/opt/openvscode-server` and `/root/.openvscode-server`, installs `code-server v4.151.0` + `Google.google-antigravity` + `af-sandbox-ttl` in-place, seeds settings & `chatLanguageModels.json`, and never touches `/workspace`.
   - Preserve prod & other deployments: deploy ONLY via GitHub Actions `deploy-dev.yml` (`pr/local-inference-vpc` on `nutmegitconsulting/dev-cf-dev-sandbox`, `main` on `nutmegitconsulting/dev-agent-flare`). Never touch `deploy-prod.yml`, `wrangler.prod.jsonc`, or upstream `agent-flare`.

## Steps
1. Save plan copy in `/workspace/projects/agent-flare/dev-agent-flare/plans/2026-12-22_code-server-migration.md`.
2. Update `af-sandbox-ttl` extension (`0.2.0`) in `dev-cf-dev-sandbox` with AI/agent activity tracking and dynamic `/v1/models` sync into `chatLanguageModels.json`; regenerate `src/ttl-extension.ts`.
3. Replace OpenVSCode-Server with `coder/code-server` v4.151.0 + `Google.google-antigravity` + default Dark Modern theme + in-place snapshot upgrade in `dev-cf-dev-sandbox` (`Dockerfile`, `src/index.ts`, tests).
4. Clean up OpenVSCode-Server references and expand Playwright E2E smoke test in `dev-agent-flare` (`src/env.ts`, `src/pages.ts`, `scripts/render-wrangler.mjs`, `scripts/smoke-code-dev.mjs`).
5. Deploy dev via GitHub CI/CD (`deploy-dev.yml` on both dev repos).
6. Verify live dev deployment with Playwright (`scripts/smoke-code-dev.mjs`) without `/reset`.
