# Security Audit Remediation Plan (2026-12-23)

## Scope
Validate, remediate, and test all security audit findings across all three repositories under `/workspace/projects/agent-flare`:

1. **`dev-cf-dev-sandbox`** — `/workspace/gemini/audit-reports/dev-cf-dev-sandbox-audit.md` (`MED-01`, `LOW-01`, `LOW-02`, `LOW-03`)
2. **`dev-cf-ai-proxy`** — `/workspace/gemini/audit-reports/dev-cf-ai-proxy-audit.md` (`MEDIUM-01`, `LOW-01`, `LOW-02`)
3. **`dev-agent-flare`** — `/workspace/gemini/audit-reports/dev-agent-flare-audit.md` + `dev-agent-flare-live.md` (`LOW-01`, `INFO-02`, `LOW-03`, `MEDIUM-04`, `LOW-05`, `INFO-06`, `INFO-07`, `MEDIUM-08`, `LOW-09`, `LOW-10`, `MEDIUM-11`, `MEDIUM-12`, `LOW-13`, `MEDIUM-14`, `HIGH-15`)

> Note: The user request listed `dev-cf-ai-proxy-audit.md` twice; `dev-agent-flare-audit.md` is the third audit report in `/workspace/gemini/audit-reports/`.

## Guardrails
- No git pushes, no Cloudflare deploys, and no production resource modifications.
- GitHub Actions workflows use `${{ secrets.* }}` only (never `${{ vars.* }}`).
- No secret values read or printed from `/workspace/.secrets/*`.

## Summary of Fixes

### `dev-cf-dev-sandbox`
- **`MED-01`**: Pin and verify `code-server-4.151.0-linux-amd64.tar.gz` SHA-256 (`91df6a8166151ff511b353a9e6b55eb07ac510c72f22d1ec2b6283e97a3bdd1a`) in both `src/index.ts` and `Dockerfile` before extraction, removing temp tarball on success or failure.
- **`LOW-01`**: Fail closed in `registerAiProxyIntercept()` and `registerSandboxControlIntercept()` when sandbox key / DO name is missing or fails `validKey()`, never falling back to literal `"sandbox"`. Harden `AiProxyGateway.fetch()` to strip `x-af-*`, `cf-access-*`, `x-sandbox-*`, `authorization`, and `cookie` headers and reject non-`/v1/` paths with `403`.
- **`LOW-02`**: Verify `workers_dev: false`, `preview_urls: false`, and no public routes in `wrangler.jsonc` / `wrangler.prod.jsonc`; document why `0.0.0.0:3000`, `--auth none`, and `--disable-workspace-trust` are intentional under Cloudflare Container isolation.
- **`LOW-03`**: Add `npm audit --omit=dev --audit-level=high` gate and pin GitHub Actions to commit SHAs in `deploy-dev.yml` and `deploy-prod.yml`.

### `dev-cf-ai-proxy`
- **`MEDIUM-01`**: Prevent custom `user.gateway_base_url` / `team.gateway_base_url` overrides from inheriting `team`/`base` (or `base`) AI Gateway tokens; validate custom URLs use `https:`. Keep `resolveToken()` behavior identical for `includeToken: true` and `false`.
- **`LOW-01`**: Restrict `X-AF-Admin-Prefix` in `resolvePrefix()` to `^/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*$`, falling back to `/admin`.
- **`LOW-02`**: Enforce 10 MiB (`MAX_INFERENCE_BODY_BYTES`) request body limit on `/v1/*` inference endpoints (both `Content-Length` fast-path and streaming byte counter) returning `413` before JSON parsing.
- **CI hygiene**: Pin GitHub Actions to commit SHAs and add `npm audit --omit=dev --audit-level=high` in `deploy-dev.yml`.

### `dev-agent-flare`
- **`LOW-01`**: Strip `cf-access-*`, `x-sandbox-*`, `x-af-*`, `cf-container-target-port`, `authorization`, and `cookie` headers in `forwardAiAdmin`.
- **`INFO-02`**: Require explicit `ALLOW_DEV_SERVICE_TOKEN === "1"` (or localhost) in addition to `DEV_SERVICE_TOKEN_ID`; enforce in `render-wrangler.mjs`, `check-deploy.mjs` (`--prod` flag), `deploy-dev.yml`, and `deploy-prod.yml`.
- **`LOW-03`**: Extract CSP script nonce from `Content-Security-Policy` header first in `injectCodeWatchdog()`, with `<head>`-scoped strict fallback.
- **`MEDIUM-04` & `HIGH-15`**: Add `src/csrf.ts` same-origin CSRF middleware protecting all mutating `/__af/*` routes (with `requireProof: true` on all `/__af/admin/*` routes). Document ops follow-up to confirm/add WAF rule on `agents.nutmegit.com`.
- **`LOW-05`**: Omit `credential` and `mode` from `role.save` audit records in `src/admin.ts`.
- **`INFO-06`**: Validate `gateway` with strict charset regex and use callback replacer in `withGateway()`.
- **`INFO-07`**: Add `assertSafeSub()` and enforce it in `userconfig.ts`, `persistence.ts`, and `prune.ts` before building R2 keys.
- **`MEDIUM-08` & `LOW-09`**: Strip `cf-access-*`, `x-af-*`, `x-sandbox-*`, `authorization`, `cookie`, and `cf-container-target-port` in both `SandboxGateway` and `AiProxyGateway`; restrict `AiProxyGateway` to `/v1/` paths.
- **`LOW-10`**: Make `sandboxKeyFor(sub)` collision-resistant (`afh-<sha256-32>`) for special-char or `>61`-char subs while preserving lossless `af-<lower>` for existing UUID/safe subs.
- **`MEDIUM-11`**: Exclude `handle.format`-marked (`hold/`) entries from pruning/deletion in `src/prune.ts` while preserving them in `backups-index.json`.
- **`MEDIUM-12`**: Pin `install.sh` to immutable commit URL and SHA-256 (`4ce214a9ab9b862c1c950f2fa7fc5cb7d8da4e62fae82e3f775e82ce8ed0265c`) in `Dockerfile`.
- **`LOW-13`**: Pin GitHub Actions to commit SHAs, add `npm audit --omit=dev --audit-level=high` gate in both workflows, and upgrade `hono` via `npm audit fix`.
- **`MEDIUM-14`**: Export `validateEnvName()` rejecting prototype keys and reserved/dangerous env vars/prefixes; enforce in `PUT /__af/admin/prefill/:email` (with email and value length checks) and `saveEnv()` in `src/admin.ts`.

## Verification
Run `npm test`, TypeScript check (`npm run check` / `npx tsc --noEmit`), and `npm audit --omit=dev --audit-level=high` across all three repositories, plus inspect `git diff` via a cross-repo verification agent.
