# Deploying Agent Flare

Requires a Cloudflare Workers Paid plan (for Containers), a Cloudflare-managed domain, and Cloudflare Access (Zero Trust).

## 1. Access, Storage & Secrets

1. **Cloudflare Access:** Zero Trust → Access → Applications → Add (Self-hosted) for your hostname (e.g. `agents.example.com`) with an Allow policy. Copy the **AUD tag** and **team domain** (`<team>.cloudflareaccess.com`). Do not create a DNS record—the Worker custom domain creates it.
2. **Storage:**
   ```bash
   npm ci
   npx wrangler r2 bucket create agent-flare-state
   npx wrangler kv namespace create agent-flare-credentials   # note <KV_ID>
   ```
3. **Worker secrets** (pass `--name <worker>` before first deploy):
   ```bash
   openssl rand -base64 48 | npx wrangler secret put MASTER_KEY   # back up safely; losing it bricks KV secrets
   npx wrangler secret put CLOUDFLARE_AI_API_TOKEN                # optional; for api_token providers
   ```
4. **Required WAF rule** (Security → WAF → Custom rules, action **Block**, before first deploy):
   ```
   (starts_with(http.request.uri.path, "/__af/") and not http.request.method in {"GET" "HEAD"} and any(http.request.headers["sec-fetch-site"][*] in {"cross-site" "same-site"}))
   ```

## 2. Deploy

### GitHub Actions (`.github/workflows/deploy-prod.yml`)

Manual `workflow_dispatch` deploy serialized via `concurrency: deploy-production` with a `github.repository` guard (update if forking).

- **Environment protection:** Create a `production` GitHub Environment with **Required reviewers** and **Deployment branches** restricted to `main`.
- **Environment Secrets** (store all config in Secrets, never plain-text Variables on a public repo):
  - **Required:** `CF_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `AF_WORKER_NAME`, `AF_HOSTNAME`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD_TAG`, `AF_KV_ID`, `AF_R2_BUCKET`, `AF_ADMIN_EMAILS`, `AF_INSTANCE_TYPE`, `AF_MAX_INSTANCES`, `AF_DEV_SANDBOX_WORKER` (remove from workflow check if unused).
  - **Optional:** `AF_FORGOTTEN_TAB_CAP_HOURS`, `AF_SNAPSHOT_CRON`, `AF_TEMPLATE_SECRETS`, `AF_LOCAL_INFERENCE_SERVICE_ID`, `AF_IMAGE`.
- **`MASTER_KEY`:** Never put `MASTER_KEY` in CI—set it once out-of-band with `wrangler secret put MASTER_KEY` (`keep_vars: true` preserves secrets; overwriting breaks KV decryption).
- **`CF_API_TOKEN` permissions:** `Workers Scripts: Edit`, `Containers / Container Registry`, `Custom Domains`, plus `Workers VPC: Bind` (if using `AF_LOCAL_INFERENCE_SERVICE_ID`); do not attach a single-IP allowlist on GitHub-hosted runners.
- **Rollout note:** `rollout_active_grace_period: 0` replaces awake containers immediately—deploy in quiet windows or snapshot/stop active users in `/__af/admin` first.

### `scripts/render-wrangler.mjs` variables

| Variable | Default / Example | Required |
|---|---|---|
| `AF_HOSTNAME` | `agents.example.com` | Yes |
| `ACCESS_TEAM_DOMAIN` | `your-team.cloudflareaccess.com` | Yes |
| `ACCESS_AUD_TAG` | Access AUD tag | Yes |
| `AF_KV_ID` | `<KV_ID>` | Yes |
| `AF_WORKER_NAME` | `agent-flare` | No |
| `AF_R2_BUCKET` | `agent-flare-state` | No |
| `AF_ADMIN_EMAILS` | `admin@example.com` (comma-separated) | No |
| `AF_INSTANCE_TYPE` | `standard-2` or `vcpu,mem_mib,disk_mb` (`0.5,4096,16000`; needs >10.4 GB disk, `standard-1` is too small) | No |
| `AF_MAX_INSTANCES` | `10` | No |
| `AF_FORGOTTEN_TAB_CAP_HOURS` | `12` (stop cap hours after last tap/keystroke) | No |
| `AF_SNAPSHOT_CRON` | `*/5 * * * *` | No |
| `AF_TEMPLATE_SECRETS` | Empty (comma-separated Worker secret names exposed as `$NAME`) | No |
| `AF_IMAGE` | `./Dockerfile` (or pushed registry image) | No |
| `AF_DEV_SANDBOX_WORKER` | Sidecar Worker name (e.g. `cf-dev-sandbox`); unset strips binding | No |
| `AF_LOCAL_INFERENCE_SERVICE_ID` | `<VPC_SERVICE_UUID>`; unset strips binding | No |
| `AF_WRANGLER_OUT` | `wrangler.jsonc` | No |

### Manual / local CLI & Workers Builds

- **Local CLI** (requires Docker):
  ```bash
  export AF_HOSTNAME=agents.example.com ACCESS_TEAM_DOMAIN=your-team.cloudflareaccess.com \
         ACCESS_AUD_TAG=... AF_KV_ID=<KV_ID> AF_ADMIN_EMAILS=admin@example.com
  node scripts/render-wrangler.mjs && npx wrangler deploy
  ```
- **Workers Builds:** Import repo, set Build `node scripts/render-wrangler.mjs`, Deploy `npx wrangler deploy`, and configure the variables above.
- **Behind TLS inspection:** Build with `AF_NO_CACHE=1 AF_BUILD_CA=<ca.crt> AF_FORBIDDEN_CA=<proxy-ca.crt> scripts/build-image.sh "$TAG"`, push with `npx wrangler containers push "$TAG"`, then render with `AF_IMAGE=<registry-image> AF_WRANGLER_OUT=wrangler.prod.jsonc node scripts/render-wrangler.mjs`, verify with `node scripts/check-deploy.mjs wrangler.prod.jsonc`, and `npx wrangler deploy --config wrangler.prod.jsonc`.

## 3. Optional Bindings

### Per-user dev sandboxes (`AF_DEV_SANDBOX_WORKER`)

Deploy the `cf-dev-sandbox` sidecar Worker once in the same Cloudflare account, then set `AF_DEV_SANDBOX_WORKER=cf-dev-sandbox` (deploy a separate sidecar `--name` if you need tenant-isolated sandboxes). Users enable it with `hermes plugins enable cloudflare-sandbox` and `hermes config set terminal.backend cloudflare_sandbox`.

### Private inference endpoint (`LOCAL_INFERENCE` / Workers VPC)

Expose an internal OpenAI-compatible `/v1/chat/completions` server (Ollama, vLLM, llama.cpp, LM Studio) over your existing `cloudflared` tunnel with no public hostname:

```bash
npx wrangler vpc service create local-inference --type http \
  --tunnel-id <TUNNEL_ID> --ipv4 192.0.2.10 --http-port 8000   # returns <VPC_SERVICE_UUID>
```

Set `AF_LOCAL_INFERENCE_SERVICE_ID=<VPC_SERVICE_UUID>`, and add a provider in `config.yaml` pointing at `http://local-inference.internal/v1` (`api_mode: chat_completions`, `default_model: <model-id>`, `models: {<model-id>: {}}`). Unset strips the VPC binding.

## 4. Templates & Smoke Check

```bash
cp -r templates/example templates/mine && cp templates/assignments.example.json assignments.json
# edit placeholders, then validate & upload (Node 22.18+):
node scripts/templates.mjs check templates/mine
node scripts/templates.mjs push templates/mine && node scripts/templates.mjs assign assignments.json
```

Verify unauthenticated access returns `302`: `curl -s -o /dev/null -w '%{http_code}\n' https://agents.example.com/`. Log in, make a change, run `fetch('/__af/stop', {method:'POST'})` in the browser console, reload, and confirm state restores. Monitor via `/__af/admin` and `npx wrangler tail`.

## 5. Admin Console (`/__af/admin`)

Accessible to `ADMIN_EMAILS` (Worker var; cannot be edited from the UI):

- **Users (`/__af/admin`):** all users with container status, backup count, role, pending-boot indicator, and global **Containers awake at once** cap (`0` = unlimited).
- **User detail (`/__af/admin/u/<sub>`):** container controls (**Keep awake** 1–2h, **Stop, saving first**), `.sqsh` backup downloads, R2 `config.yaml` editor (inline secrets refused; saving restarts running containers), sealed per-user `.env`, direct role, and **Apply now**.
- **Roles & Base config (`/__af/admin/roles`, `/__af/admin/base-config`):** manage R2 role templates, pre-assign users by email, and edit role seed or base `config.yaml` and shared `.env`.
- **Audit (`/__af/admin/audit`):** append-only log of the newest 100 admin actions (never logs secrets).
- **Theme (`/__af/admin/theme`):** per-browser cookie-backed dark theme selector (`Ember`, `Lantern`, or custom `#rrggbb`).

## 6. Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Invalid Access token` | `ACCESS_AUD_TAG` or `ACCESS_TEAM_DOMAIN` mismatch |
| "none could be restored" | All backups failed verification (untouched; check `wrangler tail`, or delete `users/<sub>/backups-index.json` in R2 to reset) |
| `MASTER_KEY must be set` | Set Worker secret (step 1) |
| Starting page hangs | Check `wrangler tail` and `max_instances` |
| Redirected to `/login` | Webapp credential changed; click Sign in with Cloudflare Access once |
| Settings reverted | Account's R2 `config.yaml` is authoritative; template `env` reapplies every boot |
| Hermes asks for a provider | No provider has a credential; check `config.inference` in `/__af/admin/users` |
| 401 / 403 on chat | Gateway rejected the Worker secret |

Container SSH is off by default; see [Debugging a container](README.md#debugging-a-container).
