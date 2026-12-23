# Plan: Agent Flare Roles → `cf-ai-proxy` Teams Sync & Verified `X-AF-User-Label` Forwarding

**Date:** 2026-12-23  
**Status:** Draft — for review (not yet implemented)  
**Scope:** `dev-cf-ai-proxy`, `dev-cf-dev-sandbox`, and `dev-agent-flare` (promote to upstream prod repos later via reviewed PRs)

## Goal & Motivation

When `cf-ai-proxy` is deployed alongside `agent-flare` (`env.AI_PROXY` bound), admins currently have to maintain roles and user/domain assignments in two places:

- `agent-flare` R2: `templates/<role>/template.json`, `config/assignments.json`, and `users/<sub>/override.json` (plus `overrideKey(email)`)
- `cf-ai-proxy` KV (`MODEL_CATALOG_KV`): `teams.json` and `assignments.json`

This plan adds:
1. **Verified `X-AF-User-Label` identity forwarding** across all three repos so email- and domain-based team assignments (and `cf-aig-metadata` logs) match requests from both **Hermes** (`sub`) and **VS Code** (`af-<sub>`).
2. **Non-destructive synchronization** from Agent Flare Roles & Assignments → `cf-ai-proxy` Teams & Assignments, triggered via a manual **"Sync Roles → AI Proxy Teams"** button in both `/__af/admin/roles` and `/__af/admin/ai/teams`, plus fail-soft automatic sync when roles, assignments, or user role overrides are saved in Agent Flare.

---

## Part 1 — Verified `X-AF-User-Label` Identity Forwarding (All 3 Repos)

Today `cf-ai-proxy`'s `pickTeam()` matches `assignments.users` and `assignments.domains` against `X-AF-User` and `X-AF-User-Label`, but neither Hermes (`X-AF-User: sub`) nor VS Code (`X-AF-User: af-<sub>`) sends `X-AF-User-Label` with the user's verified Access email.

### 1.1 `dev-cf-ai-proxy`
- **`src/index.ts`:**
  - Add `readUserLabel(request)` reading `X-AF-User-Label` (trimmed, optional).
  - Pass `{ label: readUserLabel(request), includeToken: ... }` into `resolveEffective()` in both `GET /v1/models` and `handleProxyCompletion()` (`/v1/chat/completions` and `/v1/responses`).
- **`src/effective.ts`:**
  - In `resolveEffective()`, look up `userRule` by exact `r.user === user` first, then fall back to a case-insensitive match on `options.label` so per-user rules keyed by email work from both Hermes and VS Code.
  - Resolve per-user sealed tokens using `userSecretKey(userRule?.user ?? user)` so tokens stay consistent whether matched by `sub` or email label.
- **Tests (`tests/`):**
  - Verify `X-AF-User-Label` drives email-keyed user assignments, domain assignments, and per-user overrides on `/v1/models`, `/v1/chat/completions`, and `/v1/responses`.

### 1.2 `dev-agent-flare`
- **`src/sandbox.ts`:**
  - Pass `{ sub: identity.sub, email: identity.email }` into `surface.exports.AiProxyGateway({ props: ... })` and `SandboxGateway({ props: ... })`.
- **`src/gateway.ts`:**
  - Update `AiProxyGateway` to stamp `X-AF-User-Label: email` (when present) alongside `X-AF-User: sub`.
  - Update `SandboxGateway` to stamp `X-Sandbox-User-Email: email` alongside `X-Sandbox-Key`.
- **`src/index.ts`:**
  - In `forwardDevSandbox()` and the `CODE_HOSTNAME` proxy route, stamp `X-Sandbox-User-Email: identity.email` alongside `X-Sandbox-Key` (while `forProxy()` continues stripping any client-supplied `x-sandbox-*` headers so containers and browsers cannot spoof it).
- **Tests (`tests/worker/gateway.test.ts`, `tests/worker/routing.test.ts`):**
  - Assert `X-AF-User-Label` is stamped by `AiProxyGateway` and `X-Sandbox-User-Email` is stamped (and client-spoofed values stripped) by `SandboxGateway` and Worker proxy routes.

### 1.3 `dev-cf-dev-sandbox`
- **`src/index.ts`:**
  - Add `email?: string` to `AiProxyGatewayProps` and `userEmail?: string` to DO `State`.
  - Persist `X-Sandbox-User-Email` in `DevSandbox.fetch()`.
  - Pass `{ sub, email: s.userEmail }` when registering `AiProxyGateway`.
  - Stamp `X-AF-User-Label: this.ctx.props.email` in `AiProxyGateway.fetch()` when present.
- **Tests (`tests/devsandbox.test.ts`):**
  - Verify `X-Sandbox-User-Email` is persisted and forwarded as `X-AF-User-Label` through `AiProxyGateway`, and container-supplied `X-AF-User-Label` is stripped.

---

## Part 2 — Non-Destructive Roles → Teams Sync (`dev-cf-ai-proxy` & `dev-agent-flare`)

### 2.1 `dev-cf-ai-proxy`
- **`src/admin.ts`:**
  - Add `POST /admin/sync-teams` (protected by `X-AF-Admin: 1`), accepting JSON:
    ```json
    {
      "roles": [{ "id": "engineering", "name": "engineering", "gateway_id": "optional-slug" }],
      "assignments": { "default": "optional-role", "users": {}, "domains": {} },
      "prune": false
    }
    ```
  - **Teams merge (`teams.json`):**
    - Upsert each incoming role by `id`: if absent, create `{ id, name: name || id, ...(gateway_id ? { gateway_id } : {}) }`.
    - If a team already exists, **preserve** all `cf-ai-proxy`-owned fields (`name` if customized, `gateway_id`, `gateway_base_url`, `models`, and encrypted `secret:team:<id>` tokens in KV).
    - Update `is_default` to match `assignments.default` (only when `assignments.default` is present and matches a team).
    - Keep manual `cf-ai-proxy`-only teams intact unless `prune: true` is explicitly sent (default `false`; never delete `secret:team:<id>` on non-pruned teams).
  - **Assignments merge (`assignments.json`):**
    - Replace/merge `default`, `domains` (lowercased), and `users` (lowercased) from the incoming payload, preserving any `users` entries whose target team is a manual `cf-ai-proxy`-only team not in Agent Flare's roles list.
  - Return JSON summary:
    ```json
    {
      "ok": true,
      "created_teams": 0,
      "existing_teams": 0,
      "total_teams": 0,
      "synced_users": 0,
      "synced_domains": 0,
      "default_team": null
    }
    ```
  - On `GET /admin/teams`, when `X-AF-Sync-Available: 1` is present (set by `agent-flare`'s `forwardAiAdmin`), render a **"Sync Roles from Agent Flare"** form posting to `${prefix}/sync-from-agent-flare` and show a confirmation banner when `?synced=1` is present. When `cf-ai-proxy` runs standalone without that header, keep the button hidden.
- **Tests (`tests/`):**
  - Cover first sync, idempotent re-sync, preservation of custom `name`/`gateway_id`/`gateway_base_url`/`models`/encrypted tokens, manual team & manual user-assignment preservation, and `X-AF-Admin: 1` enforcement.

### 2.2 `dev-agent-flare`
- **New `src/ai-sync.ts`** (`buildAiProxySyncPayload(env)` + `syncTeamsToAiProxy(env)`):
  - List all roles from `templates/*/template.json` in `BACKUP_BUCKET`, reading optional first provider `gateway_id` if valid.
  - Load `config/assignments.json` (`default`, `users`, `domains`).
  - Scan per-user overrides (`overrideKey` entries in R2) and merge any user with an explicit `override.role` into `assignments.users` so Agent Flare role overrides apply in `cf-ai-proxy` too.
  - Count any Access `groups` rules in `config/assignments.json` and include them in the summary (since `cf-ai-proxy` does not query Cloudflare Access groups directly).
  - POST JSON payload to `env.AI_PROXY.fetch("https://ai-proxy.internal/admin/sync-teams", { method: "POST", headers: { "Content-Type": "application/json", "X-AF-Admin": "1" }, body })`.
- **`src/index.ts` & `src/admin.ts`:**
  - Set `X-AF-Sync-Available: 1` in `forwardAiAdmin` when `c.env.AI_PROXY` is bound.
  - Handle `POST /__af/admin/ai/sync-from-agent-flare` (registered before `forwardAiAdmin`) and `POST /__af/admin/roles/sync-ai`: call `syncTeamsToAiProxy(c.env)`, write an audit entry (`action: "ai_proxy.sync_teams"`), and redirect back with `?synced=1` (or show an error page on failure).
  - Render **"Sync Roles → AI Proxy Teams"** button on `/__af/admin/roles` when `c.env.AI_PROXY` is bound.
  - Trigger fail-soft auto-sync (`void syncTeamsToAiProxy(c.env).catch(...)`) after saving/deleting a role, updating `assignments.json` (`POST /assign`, `POST /u/:sub/role`, default role change), or saving a user role override (`POST /u/:sub/override`) when `c.env.AI_PROXY` is bound.
- **Tests (`tests/worker/`):**
  - Cover payload construction, override merging, manual sync endpoints + CSRF/admin guards, audit logging, and fail-soft auto-sync when `AI_PROXY` is unbound or returns an error.

---

## Security & Guardrails

- **Never copy secrets:** API keys/secrets from `agent-flare` are never copied to `cf-ai-proxy`; AI Gateway tokens stay write-only encrypted in `MODEL_CATALOG_KV` via `/__af/admin/ai`.
- **Auth & CSRF:** All admin sync routes sit behind Cloudflare Access + `ADMIN_EMAILS` + `checkSameOriginCsrf({ requireProof: true })`.
- **Spoof resistance:** `X-AF-User-Label` and `X-Sandbox-User-Email` are stamped exclusively from verified Access JWTs / Worker props outside the container; client- and container-supplied values are stripped.
- **GitHub Actions:** Strictly `${{ secrets.* }}` only (never `${{ vars.* }}`).

---

## Deployment & Verification Order

1. Deploy `dev-cf-ai-proxy` (`POST /admin/sync-teams` + `X-AF-User-Label` handling).
2. Deploy `dev-cf-dev-sandbox` (`X-Sandbox-User-Email` persistence + `X-AF-User-Label` on VS Code `AiProxyGateway` — hits cached container image).
3. Deploy `dev-agent-flare` (sync UI/auto-sync + `X-AF-User-Label` on Hermes + `X-Sandbox-User-Email` forwarding — hits cached container image).
4. Verify live on `agents-dev.hermes-test.app` and `code-dev.hermes-test.app`:
   - Click **Sync Roles → AI Proxy Teams** and confirm teams + assignments appear in `/__af/admin/ai/teams` while existing dev tokens, gateways, and models are preserved.
   - Verify requests from both VS Code and Hermes resolve the synced team via `X-AF-User-Label`.
5. Promote to upstream `cf-ai-proxy`, `cf-dev-sandbox`, and `agent-flare` via reviewed PRs.
