# Content-Hashed Container Image Caching in CI/CD

**Date:** 2026-12-23  
**Status:** Implemented (pending push/CI verification)  
**Scope:** `dev-agent-flare` / `agent-flare` and `dev-cf-dev-sandbox` / `cf-dev-sandbox`

## Verified Implementation Notes

- **Registry existence check & digest lookup:** `scripts/ensure-container-image.mjs` uses `npx wrangler containers registries credentials registry.cloudflare.com --pull --json` (stripping any leading banner output) to obtain a short-lived pull password, then sends `HEAD https://registry.cloudflare.com/v2/<ACCOUNT_ID>/<REPO>/manifests/ch-<hash16>` with OCI/Docker manifest `Accept` headers. HTTP `200` returns `Docker-Content-Digest` (`sha256:...`); HTTP `404` triggers `npx wrangler containers build . -t <REPO>:ch-<hash16> --push` followed by a verifying `HEAD` lookup.
- **`DurableObjectContainerImage` digest-pinning requirement:** Wrangler's `validateDurableObjectContainerImages` strictly requires `containers[].images.sandbox` (under `scheduling_policy: "durable_object"`) to be `{ "image": "registry.cloudflare.com/<ACCOUNT_ID>/<REPO>@sha256:<64-hex>" }` (digest-pinned, NOT `:tag`). `dev-cf-dev-sandbox` therefore passes `--pin-digest` (default `true` in its script) and validates the `@sha256:` ref in `scripts/render-wrangler.mjs`. `dev-agent-flare` (`scheduling_policy: "default"`) accepts `:ch-<hash16>` tag refs.
- **Repository names:**
  - `dev-agent-flare`: `${AF_WORKER_NAME:-agent-flare}-agentsandbox` (e.g. `agent-flare-dev-agentsandbox`)
  - `dev-cf-dev-sandbox`: `cf-dev-sandbox-devsandbox-sandbox` (dev) / `agent-flare-sandbox-devsandbox-sandbox` (prod)
- **Manual rebuild override:** All workflows expose `workflow_dispatch.inputs.force_rebuild` (`boolean`, default `false`). All configuration continues to use `${{ secrets.* }}` only.

## Problem

Every `Deploy dev` and `Deploy prod` run builds and pushes a fresh container image from `./Dockerfile`, even when only Worker TypeScript, workflow config, or secrets changed (for example, adding `AF_CODE_HOSTNAME` or tweaking `src/code-watchdog.ts`).

- `agent-flare` deploys currently take ~9 minutes because the Hermes image rebuilds on every run.
- Unnecessary image pushes can also roll awake containers even when nothing inside the container filesystem changed.

## Proposed Solution

Use **content-hashed image tags** in Cloudflare's managed Container Registry (`registry.cloudflare.com/<ACCOUNT_ID>/<APP>:<HASH>`) instead of `git diff` path filters or manual skip flags.

### Why content hashing over `git diff` path filtering
- Works identically on `push`, manual `workflow_dispatch`, retries, branch switches, and rollbacks.
- Guarantees reproducible image tags tied directly to the exact inputs copied into the image.
- Avoids stale-tag bugs from force pushes or missing base SHAs.
- Automatically keeps the same image digest on Worker-only deploys so running containers are not churned.

## Container Input Sets

### 1. `dev-agent-flare` / `agent-flare`
From `Dockerfile` (`COPY`/`ADD` instructions):
- `Dockerfile`
- `container/**`
- `start-hermes.sh`

*(Note: `scripts/render-wrangler.mjs` **already** supports `AF_IMAGE` to replace `"image": "./Dockerfile"` with a registry ref.)*

### 2. `dev-cf-dev-sandbox` / `cf-dev-sandbox`
From `Dockerfile` (`COPY`/`ADD` instructions):
- `Dockerfile`
- `vscode-ext/**` *(Note: `src/ttl-extension.ts` already upgrades `af-sandbox-ttl` in-place via `ensureCodeServer()` on wake, so rebuilding on `vscode-ext/**` is only needed to keep fresh images up to date.)*

Also add a `.dockerignore` in `dev-cf-dev-sandbox` (excluding `.git`, `node_modules`, `tests`, `plans`, `*.md`) so rebuild contexts stay minimal.

## Design Changes

### A. Compute the image hash in CI (shared pattern)
```bash
IMAGE_TAG="$(
  find Dockerfile container start-hermes.sh -type f 2>/dev/null \
    | LC_ALL=C sort \
    | xargs sha256sum \
    | sha256sum \
    | cut -c1-16
)"
IMAGE_REF="registry.cloudflare.com/${CLOUDFLARE_ACCOUNT_ID}/${IMAGE_NAME}:${IMAGE_TAG}"
```

*(For `cf-dev-sandbox`, hash `Dockerfile vscode-ext` instead.)*

### B. Check-or-build step before `wrangler deploy`
1. Check whether `IMAGE_REF` already exists in Cloudflare's managed registry (verify exact CLI/API behavior during implementation: `npx wrangler containers images list` or Cloudflare registry API / `docker manifest inspect`).
2. **Cache hit (tag exists):** Skip `wrangler containers build` and `wrangler containers push`.
3. **Cache miss (tag missing):** Build and push once:
   ```bash
   npx wrangler containers build . -t "${IMAGE_REF}" --push
   ```
   *(Or separate `build` + `push` steps depending on Wrangler version behavior.)*
4. Pass `AF_IMAGE="${IMAGE_REF}"` into `scripts/render-wrangler.mjs` and run `wrangler deploy`.
5. Optionally expose a `force_rebuild` boolean input on `workflow_dispatch` to bypass the cache check when base-image upstream packages need refreshing (e.g., `apt` security updates without a `Dockerfile` edit).

### C. `dev-agent-flare` workflow updates
- `.github/workflows/deploy-dev.yml` and `.github/workflows/deploy-prod.yml`:
  - Add the hash + check-or-build step before `Render wrangler config`.
  - Pass `AF_IMAGE: ${{ steps.image.outputs.ref }}` into `Render wrangler config`.
  - Keep `CLOUDFLARE_API_TOKEN` / `CF_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` sourced strictly from `${{ secrets.* }}` (never GitHub Variables).
  - Verify `scripts/check-deploy.mjs --prod` allows `registry.cloudflare.com/...` refs (it already does — it only forbids `AF_BASE_IMAGE` / `agent-flare-local-base`).

### D. `dev-cf-dev-sandbox` config & workflow updates
- Update `scripts/render-wrangler.mjs` to support an optional `AF_IMAGE` env var that swaps:
  ```jsonc
  "images": { "sandbox": { "dockerfile": "./Dockerfile" } }
  ```
  to a registry image ref supported by the pinned Wrangler version (confirm exact `wrangler` schema for `containers[].images.sandbox` vs `containers[].image` before editing).
- Update `tests/render-wrangler.test.mjs` to cover rendering with and without `AF_IMAGE`.
- Add `.dockerignore` excluding `.git`, `node_modules`, `tests`, `*.local.jsonc`.
- Add the hash + check-or-build step to `.github/workflows/deploy-dev.yml` and `.github/workflows/deploy-prod.yml`.

## Open Questions / Things to Verify Before Implementing

1. **Exact registry existence check:** Confirm the fastest, most reliable read-only check for `registry.cloudflare.com/<ACCOUNT_ID>/<APP>:<TAG>` using the CI deploy token (no extra Docker login friction if Wrangler handles auth directly).
2. **`wrangler` schema for `DevSandbox` named images:** Verify whether `images.sandbox` accepts a pre-pushed registry URI (e.g. `{ "image": "registry.cloudflare.com/..." }` or string form) with Container Snapshots (`scheduling_policy: "durable_object"`).
3. **Separate dev vs prod image repos:** Use distinct image names (e.g., `agent-flare-dev` vs `agent-flare`, and `cf-dev-sandbox` vs `agent-flare-sandbox`) so dev pushes never collide with or affect prod tags.
4. **Retention / cleanup:** Periodically prune old unused tags (keeping the currently deployed tag + last N tags) once image churn warrants it.
5. **Base image / upstream drift:** Decide whether to add a scheduled or manual `force_rebuild` flag so unpinned OS/apt/Node updates can be picked up deliberately without changing `Dockerfile`.
6. **Simpler fallback option:** If full content-hashed registry management feels heavier than needed, a minimal alternative is a `workflow_dispatch` `skip_image` input that queries the currently deployed image ref from Cloudflare and passes it as `AF_IMAGE` for config-only redeploys.

## Rollout Plan

1. Verify Wrangler's `containers images list` / `build --push` behavior and `images.sandbox` schema in `dev-agent-flare` first (since `render-wrangler.mjs` already supports `AF_IMAGE`).
2. Test two consecutive `Deploy dev` runs in `dev-agent-flare`:
   - First run: cache miss → builds and pushes hashed tag → deploys.
   - Second run (Worker-only change or re-dispatch): cache hit → skips build/push → deploys in seconds.
3. Verify an awake Hermes container and a cold wake both work normally against the registry-backed image.
4. Mirror the pattern to `dev-cf-dev-sandbox`, verifying existing `DevSandbox` Container Snapshots still restore cleanly.
5. Promote to upstream `agent-flare` and `cf-dev-sandbox` via reviewed PRs.
