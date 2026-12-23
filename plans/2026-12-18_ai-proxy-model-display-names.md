# Curated Model Display Names & Structured Models Admin UI (`dev-cf-ai-proxy`)

## Goal Description

Let admins control the exact **display name** (including price-tier prefixes like `..$`, `.$$`, `$$$`, and context size tags like `(128k)` / `(1M)`) for every model directly in `dev-cf-ai-proxy` (`/__af/admin/ai/models`), so Hermes (`discover_models: true`) and VS Code extensions automatically show the desired labels in their model pickers **without touching `config.yaml`**.

---

## How It Works

`dev-cf-ai-proxy` already separates the exposed `id` from `upstream_model`:
- **`GET /v1/models`** returns each model's curated display string as `id` (and `name`), plus `context_length`, while hiding `upstream_model`.
- **`POST /v1/chat/completions` & `POST /v1/responses`** accept **either** the display `id` (from Hermes / VS Code pickers) **or** the raw `upstream_model` (from scripts/CLIs), validate against the allowlist, and always forward `upstream_model` to Cloudflare.
- `lambda-vector` (`... Inkling 2 Mini (128k)`) remains on `http://local-inference.internal/v1` (Workers VPC), while all Cloudflare models (`..$`, `.$$`, etc.) are managed centrally in `/__af/admin/ai/models`.

---

## Proposed Changes

### Component: `dev-cf-ai-proxy`

#### [MODIFY] [catalog.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/catalog.ts)
- Include `name: m.id` alongside `id: m.id`, `object: "model"`, `owned_by`, and `context_length` in `formatModelsResponse()` so both `id`-reading and `name`-reading clients display the exact label.
- Add `findCuratedModel(models, requested)` that matches `m.id === requested` first, then `m.upstream_model === requested` (so raw `@cf/...` calls keep working alongside display-name calls).

#### [MODIFY] [index.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/index.ts)
- Use `findCuratedModel(effective.models, requestedModel)` in `handleProxyCompletion()` so both display names and raw upstream IDs resolve cleanly to `curated.upstream_model ?? curated.id`.

#### [MODIFY] [admin.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/src/admin.ts)
- Upgrade `/admin/models` (`/__af/admin/ai/models`) from JSON-only to a **structured Model Manager**:
  - **Table of current models** (preserving display order) with **Move Up / Move Down**, **Edit**, and **Delete** buttons.
  - **Add / Edit Model form:**
    - **Display Name (`id`)** — e.g. `..$ CF GPT OSS 20b (128k)` (or Braille-spaced `..$⠀CF⠀GPT⠀OSS⠀20b⠀(128k)` if desired for CLI compatibility)
    - **Upstream Model (`upstream_model`)** — e.g. `@cf/openai/gpt-oss-20b`
    - **Owner (`owned_by`)** — default `cloudflare`
    - **Context Length (`context_length`)** — e.g. `128000`
  - Keep the **Raw JSON Editor** in a `<details>` block below for bulk copy/paste edits.

#### [MODIFY] [proxy.test.ts](file:///workspace/projects/agent-flare/dev-cf-ai-proxy/tests/proxy.test.ts)
- Add unit tests for:
  - Display-name `id` + `name` in `GET /v1/models`
  - Matching by either display `id` or raw `upstream_model` in `POST /v1/chat/completions` (always forwarding `upstream_model` upstream)
  - Structured `/admin/models` add, edit, reorder, and delete actions in KV.

#### Seed Updated `models.json` in `dev-cf-ai-proxy-catalog` KV
Update the 4 dev models in KV to use your price-tier display names right away:
- `..$ CF Gemma 4 26b (256k)` → `@cf/google/gemma-4-26b-a4b-it` (`256000`)
- `..$ CF GPT OSS 20b (128k)` → `@cf/openai/gpt-oss-20b` (`128000`)
- `..$ CF Inkling 2 Small (1M)` → `@cf/thinkingmachines/inkling-2-small` (`1000000`)
- `.$$ CF DeepSeek V4.1 Flash 1214 (1M)` → `@cf/deepseek-ai/deepseek-v4.1-flash-1214` (`1048576`)

---

## Decision Locked In

- **Display Name Spacing:** Use **normal ASCII spaces** (`..$ CF Gemma 4 26b (256k)`, `..$ CF GPT OSS 20b (128k)`, `..$ CF Inkling 2 Small (1M)`, `.$$ CF DeepSeek V4.1 Flash (1M)`).

---

## Verification Plan
1. `cd /workspace/projects/agent-flare/dev-cf-ai-proxy && npm test && npm run check`
2. Deploy via `deploy-dev.yml` (quick ~45s Worker-only deploy).
3. Open `https://agents-dev.hermes-test.app/__af/admin/ai/models` to verify structured add/edit/reorder UI, then refresh Hermes's model picker (`discover_models: true`) to confirm the price-tier display names appear automatically without touching `config.yaml`.
