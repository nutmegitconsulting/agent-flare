# AI Proxy Teams & Encrypted Tokens Admin UI + Secrets-Only GitHub CI/CD

## Goal Description

Two focused updates before running the 3-stage dev CI/CD rollout and attaching `wrangler tail`:
1. **GitHub Secrets Only (No GitHub Variables) Across All 3 Repos:**
   - Migrate every configuration item we created as a GitHub Variable (`vars.*`) to a **GitHub Secret (`secrets.*`)** and delete the GitHub Variables.
   - Update all `.github/workflows/*.yml` in `dev-cf-ai-proxy`, `dev-cf-dev-sandbox`, and `dev-agent-flare` to read exclusively from `${{ secrets.* }}`.
   - Remove the one-size-fits-all `CLOUDFLARE_AI_API_TOKEN` requirement from `dev-cf-ai-proxy`'s `deploy-dev.yml` (AI Gateway tokens are now managed per-team / per-user inside the Admin UI).
2. **Base → Team → Per-User Config Inheritance in `/__af/admin/ai` (Mirroring Agent Flare's `effective.ts`):**
   - Exact same three-layer precedence as Agent Flare's `Base config.yaml` → `Role/Team` → `Per-User override`:
     1. **Base Config (`/admin/base`):** Global fallback `gateway_id` / `gateway_base_url`, curated `models.json` catalog, and optional AES-256-GCM encrypted base AI Gateway API token (`secret:base`).
     2. **Teams & Assignments (`/admin/teams`):** Named teams (`gateway_id?`, `gateway_base_url?`, `models?`, optional encrypted `secret:team:<id>`) plus `assignments.json` (`users` → `domains` → `default`, mirroring Agent Flare's `templates/assignments.example.json`). Blank fields inherit from **Base**.
     3. **Per-User Overrides (`/admin/users`):** Optional direct `team_id` override, optional `gateway_id` / `gateway_base_url` override, optional `models` override, optional encrypted `secret:user:<user>`, `extra_headers`, and `disabled` kill switch. Blank fields inherit from **Team → Base**.
   - Single `resolveEffective()` function shared by both `/v1/*` routing and the `/admin/users` UI (showing each user's effective gateway, token source `user | team | base | none`, and allowed models so runtime and UI never disagree).
   - Encrypt all AI Gateway tokens at rest in `MODEL_CATALOG_KV` using AES-256-GCM derived from `MASTER_KEY` (reusing `/workspace/.secrets/dev-master-key.txt` in dev; standalone `README.md` instructs others to run `openssl rand -base64 48`). Plaintext tokens are **never** echoed back in the Admin UI HTML.

```mermaid
flowchart TD
    Request["Incoming /v1/* Request\n(verified X-AF-User + X-AF-Surface)"]
    Effective["resolveEffective(user)\nLayering: User Override > Team (user > domain > default) > Base Config"]
    Disabled["403 User Disabled"]
    ResolveTok["Unseal Effective Token (AES-256-GCM / MASTER_KEY)\nsource: user ──▶ team ──▶ base"]
    NoTok["503 No AI Gateway Token Configured\n(configure in /__af/admin/ai)"]
    Upstream["Forward to Effective Cloudflare AI Gateway\nAuthorization: Bearer <unsealed token>\ncf-aig-metadata (user, label, team, source, surface, gateway)\n+ X-AF-User + X-AF-User-Label + X-AF-Surface + extra_headers"]

    Request --> Effective
    Effective -->|"disabled: true"| Disabled
    Effective -->|"active"| ResolveTok
    ResolveTok -->|"missing"| NoTok
    ResolveTok -->|"found & model allowed"| Upstream
```

---

## User Review Required

> [!IMPORTANT]
> **GitHub Secrets-Only Cleanup:**
> We will delete every GitHub Variable we created (`AI_PROXY_WORKER_NAME`, `AI_GATEWAY_ACCOUNT_ID`, `AF_AI_PROXY_WORKER`, `AF_AI_PROXY_HOSTNAME`, `AF_CODE_HOSTNAME`, etc.) and recreate them as GitHub **Secrets** in the `development` environment. Your existing `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets will **not** be touched.

> [!IMPORTANT]
> **Encryption Key (`MASTER_KEY`):**
> `dev-cf-ai-proxy` will encrypt team/user AI Gateway tokens in KV using AES-256-GCM derived from `MASTER_KEY` (seeded in dev from `/workspace/.secrets/dev-master-key.txt` into GitHub `development` secret `MASTER_KEY` and pushed via `wrangler secret put MASTER_KEY` on deploy). Rotating `MASTER_KEY` later invalidates stored KV tokens until re-entered in `/__af/admin/ai`.

---

## Proposed Changes

### Component 1: `dev-cf-ai-proxy` (Teams, Encrypted KV Tokens, Admin UI & Secrets-Only CI)

#### [NEW] [secrets.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/secrets.ts)
- AES-256-GCM `seal(masterKey, plaintext)` and `unseal(masterKey, ciphertext)` via Web Crypto (same cryptographic design as `dev-agent-flare/src/secrets.ts`).
- KV key helpers: `teamSecretKey(teamId)` (`secret:team:<id>`) and `userSecretKey(user)` (`secret:user:<user>`).

#### [NEW] [teams.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/teams.ts)
- KV-backed `teams.json` in `MODEL_CATALOG_KV` (30s in-memory cache + `resetTeamsCache()`):
  ```ts
  export interface TeamRule {
    id: string;                 // lowercase slug, e.g. "default", "engineering"
    name: string;               // display name
    gateway_id?: string;        // Cloudflare AI Gateway slug
    gateway_base_url?: string;  // optional full override URL
    models?: string[];          // optional curated model ID subset (empty = all models.json)
    is_default?: boolean;       // fallback team for unassigned users
  }
  ```

#### [MODIFY] [users.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/users.ts)
- Add `team_id?: string` to `UserGatewayRule`.
- Update `resolveUserRoute()` to resolve in order:
  1. `disabled` → `403`
  2. `team`: `user.team_id` → team with `is_default: true` → `null`
  3. Gateway URL: user override → resolved team → env default
  4. Encrypted API token: user override → resolved team → default team (returning `503` if none configured)
  5. Allowed models: team's `models` subset (if non-empty) intersected with `models.json`, else full `models.json`.

#### [NEW] [effective.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/effective.ts)
- Mirrors [dev-agent-flare/src/effective.ts](file:///workspace/projects/agent-flare/dev-agent-flare/src/effective.ts):
  - Single `resolveEffective(user, label, { base, teams, assignments, userOverride, tokenPresence })` used by **both** `/v1/*` and `/admin/users`.
  - Team resolution precedence: `userOverride.team_id` (`override`) → `assignments.users[user|label]` (`direct`) → `assignments.domains[domain]` (`domain`) → `assignments.default` (`default`) → `null`.
  - Field inheritance (`gateway_id`/`gateway_base_url`, `models`, encrypted token source `user | team | base | none`): **User Override > Resolved Team > Base Config**.

#### [MODIFY] [admin.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/admin.ts)
- Four tabs under `/__af/admin/ai` (respecting `X-AF-Admin-Prefix`, mirroring `/__af/admin`):
  - **Users (`/admin/users`):** Shows each user's **effective** team, gateway, and token source (`user` / `team` / `base` / `none`), plus per-user override controls (direct `team_id`, `gateway_id` override, `models` override, write-only encrypted token override, `extra_headers`, `disabled`).
  - **Teams (`/admin/teams`):** Create/edit/delete teams (`gateway_id`, `models` subset, write-only encrypted team token) + manage `assignments.json` (`default` team, domain → team, user → team).
  - **Base Config (`/admin/base`):** Edit global fallback `gateway_id` / `gateway_base_url` and write-only encrypted base AI Gateway token (`secret:base`).
  - **Models (`/admin/models`):** Live JSON editor for `models.json` in KV.

#### [NEW] [README.md](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/README.md)
- Standalone documentation so `cf-ai-proxy` works independently of Agent Flare:
  - How to generate your own `MASTER_KEY` (`openssl rand -base64 48`) and back it up safely.
  - How to create `MODEL_CATALOG_KV` (`npx wrangler kv namespace create ...`).
  - GitHub Actions setup using **GitHub Secrets only** (`secrets.*`, never GitHub Variables).
  - How to configure Teams, Default Team, per-user AI Gateway overrides, encrypted API tokens, and curated `models.json` via `/admin`.

#### [MODIFY] [index.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/index.ts), [deploy-dev.yml](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/.github/workflows/deploy-dev.yml), [proxy.test.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/tests/proxy.test.ts)
- Wire team/user resolution + unsealed token into `/v1/models`, `/v1/chat/completions`, and `/v1/responses` (stamping `cf-aig-metadata: { user, label?, team?, surface, gateway }`).
- Update `deploy-dev.yml`: `${{ secrets.* }}` ONLY, require `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `AI_PROXY_KV_ID`, `MASTER_KEY` (no `CLOUDFLARE_AI_API_TOKEN`), and run `wrangler secret put MASTER_KEY`.
- Expand `proxy.test.ts` to cover AES-256-GCM seal/unseal, team → default team → user override resolution, missing token `503`, team model scoping, and `/admin/teams` + `/admin/users` CRUD with zero plaintext token leakage.

---

### Component 2: `dev-cf-dev-sandbox` & `dev-agent-flare` (Secrets-Only CI/CD)

#### [MODIFY] [deploy-dev.yml](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/.github/workflows/deploy-dev.yml) & [deploy-prod.yml](file:///workspace/projects/agent-flare/dev-cf-dev-sandbox/.github/workflows/deploy-prod.yml)
- Replace `${{ vars.* }}` with `${{ secrets.* }}` for `AF_AI_PROXY_WORKER` and `AF_AI_PROXY_HOSTNAME`.
- Delete GitHub Variables we created on `nutmegitconsulting/dev-cf-dev-sandbox` and recreate them as GitHub Secrets.

#### [MODIFY] [deploy-dev.yml](file:///workspace/projects/agent-flare/dev-agent-flare/.github/workflows/deploy-dev.yml) & [deploy-prod.yml](file:///workspace/projects/agent-flare/dev-agent-flare/.github/workflows/deploy-prod.yml)
- Replace `${{ vars.* || secrets.* }}` with `${{ secrets.* }}` ONLY for `AF_DEV_SANDBOX_WORKER`, `AF_CODE_HOSTNAME`, `AF_AI_PROXY_WORKER`, and `AF_AI_PROXY_HOSTNAME`.
- Delete GitHub Variables we created on `nutmegitconsulting/dev-agent-flare` and recreate them as GitHub Secrets.

---

### Component 3: Staged Dev Rollout & `wrangler tail`

1. **Stage 1:** Commit, push, and run + watch `deploy-dev.yml` on `dev-cf-ai-proxy` (`main`).
2. **Stage 2:** Once Stage 1 is green, commit, push, and run + watch `deploy-dev.yml` on `dev-cf-dev-sandbox`.
3. **Stage 3:** Once Stages 1 & 2 are green, commit, push, and run + watch `deploy-dev.yml` on `dev-agent-flare`.
4. **Stage 4:** Attach background `npx wrangler tail` daemons to all three deployed dev workers (`/tmp/tail-ai-proxy.log`, `/tmp/tail-sandbox.log`, `/tmp/tail-agent-flare.log`) and present the live test checklist.

---

## Verification Plan

### Automated Tests
1. `cd /workspace/projects/agent-flare/dev-cf-ai-proxy && npm test && npm run check`
2. `cd /workspace/projects/agent-flare/dev-cf-dev-sandbox && npm test && npm run check`
3. `cd /workspace/projects/agent-flare/dev-agent-flare && npm test && npx tsc --noEmit`
4. Verify `gh variable list` (repo & `development` env) has zero variables created by us across all 3 repos, and zero `${{ vars.* }}` remain in our workflow additions.

### Manual Verification (Once Deployed + Tails Connected)
1. Open `https://<dev-agent-flare-host>/__af/admin/ai` → create a **Default Team** with your AI Gateway slug + API token, and verify the curated `models.json` list.
2. Open `https://<code-dev-host>/` → verify OpenVSCode-Server boots without waking Hermes, `curl -s https://cf-aig-proxy.dev/v1/models` returns the team's curated models, and `docker version` lazy-starts `dockerd`.
3. Open `https://<dev-agent-flare-host>/` → verify Hermes `v1.0.5` boots, shares `/workspace` in `DevSandbox`, and streams inference through `https://cf-aig-proxy.dev/v1` while `wrangler tail` logs show traffic across all three workers.
