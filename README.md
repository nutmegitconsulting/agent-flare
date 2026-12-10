# Agent Flare

Runs a private [Hermes Agent](https://hermes-agent.nousresearch.com/) per team member on Cloudflare, in the browser—nothing to install locally.

```
Browser ── HTTPS ──▶ Cloudflare Access ──▶ Worker ──▶ User Sandbox ──▶ Hermes :9120
                                             │            │
                                             │            └─ squashfs snapshots ──▶ R2
                                             └─ encrypted per-user secrets ────────▶ KV
```

- **Isolated per user:** Worker verifies the Access JWT and routes by Access `sub`; containers have no public ingress (`workers_dev` and `preview_urls` off).
- **Single sign-in:** Hermes trusts the Worker-verified identity via an HKDF-derived secret.
- **Persistent state, idle sleep:** Containers sleep when idle and restore verified R2 squashfs snapshots on wake.
- **Zero-setup inference:** R2 templates seed providers/models on first launch; optional private inference via Workers VPC (`AF_LOCAL_INFERENCE_SERVICE_ID`).

User guide: [docs/USER-GUIDE.md](docs/USER-GUIDE.md) · Setup & deployment: [ONBOARDING.md](ONBOARDING.md)

## Architecture & State

Container disks are ephemeral; `/home/hermes/.hermes` is hydrated on every boot inside the user's Durable Object:

1. Restore newest R2 backup (`users/<sub>/backups-index.json` → `backups/<id>/data.sqsh`), verify file count, bytes, and SQLite `quick_check`, then swap into place. Corrupt backups fall back to older ones; if all fail, the container refuses to start so history isn't overwritten.
2. Decrypt sealed user secret files from KV (AES-256-GCM derived from `MASTER_KEY`, ~12 MB/user cap).
3. Apply first-launch template files/defaults, managed `env` (`$NAME` from `TEMPLATE_SECRETS`), and the account's R2 `config.yaml`, then start Hermes.

- **Snapshots:** `container/af_state.py` uses SQLite's backup API, excludes logs/caches/credential files, and snapshots periodically and on stop. `config.yaml`, chats, memories, and `workspace/` live unencrypted in R2—treat the bucket as sensitive. **Back up `MASTER_KEY`:** losing or rotating it makes KV secrets unreadable.
- **Idle sleep & wake:** Driven by the Hermes status chip (`SLEEP_AFTER`, default 30m), with 1–2h keep-awake leases and a `FORGOTTEN_TAB_CAP_HOURS` (default 12h) backstop. Only user navigation wakes a stopped container; stopping snapshots first.

## Templates & Providers

Templates (`templates/<name>/template.json`, `config.yaml`, `files/`) live in R2 and are gitignored locally (`templates/example/` shows the format). Manage them with Node 22.18+:

```bash
node scripts/templates.mjs check|push templates/mine
node scripts/templates.mjs assign assignments.json   # email → Access group → domain → default
```

Providers supply credentials via `CLOUDFLARE_AI_API_TOKEN` (`mode: "api_token"`), a Worker secret listed in `TEMPLATE_SECRETS` (`mode: "user_env"` + `"$NAME"`), or per-user sealed `.env` / `PUT /__af/admin/prefill/:email`. Missing secrets skip that provider rather than blocking boot.

## Admin UI (`/__af/admin`)

Server-rendered admin console for users listed in the `ADMIN_EMAILS` Worker var:

- **Users (`/__af/admin`):** container state, backup count, role, pending-boot status, and global awake-container cap.
- **User detail (`/__af/admin/u/<sub>`):** container controls, `.sqsh` backup downloads, R2 `config.yaml` editor, sealed per-user `.env`, direct role, and **Apply now**.
- **Roles (`/__af/admin/roles`):** R2 role templates, email pre-assignment, role seed `config.yaml`, and base `config.yaml` + shared `.env` (`/__af/admin/base-config`).
- **Audit (`/__af/admin/audit`):** append-only log of the newest 100 admin actions (never logs secrets).
- **Theme (`/__af/admin/theme`):** per-browser cookie-backed dark theme selector.

## Security & Routes

**Required WAF rule** (action **Block** on your hostname before deploying—prevents cross-site writes to `/__af/*`):

```
(starts_with(http.request.uri.path, "/__af/") and not http.request.method in {"GET" "HEAD"} and any(http.request.headers["sec-fetch-site"][*] in {"cross-site" "same-site"}))
```

All routes require Access; unlisted paths proxy to the caller's Hermes webapp:

| Route | Purpose |
|---|---|
| `GET /__af/status`, `POST /__af/{snapshot,stop,wake}` | Container state, snapshot, stop, wake |
| `GET/POST /__af/lease`, `POST /__af/lease/stop`, `POST /__af/activity` | Status chip lease & activity reporting |
| `/__af/admin`, `GET /__af/admin/users` | Admin UI & JSON user/backup status |
| `POST /__af/admin/users/:sub/{stop,snapshot,prune}`, `PUT /__af/admin/prefill/:email` | Admin user actions & `.env` prefill |

## Deploying, Testing & Debugging

- **Deploy:** See [ONBOARDING.md](ONBOARDING.md) for GitHub Actions (`.github/workflows/deploy-prod.yml`), Workers Builds, and local CLI deploys via `scripts/render-wrangler.mjs`.
- **Tests:** `npm test` (Worker unit), `tests/container/run.sh` (container smoke—rerun when bumping `HERMES_COMMIT` in `Dockerfile`), `node tests/e2e/run.mjs` (local end-to-end).
- **Limits:** Sleeping containers pause Hermes scheduled jobs/gateways; only `/home/hermes/.hermes` persists across restarts (set `terminal.home_mode: profile` for OS dotfiles).

### Debugging a container

SSH is disabled (`ssh.enabled: false`). Use `npx wrangler tail` and `/__af/admin` first. If you need a shell, temporarily set `ssh.enabled: true` with an `ssh-ed25519` key in `authorized_keys`, deploy, run `npx wrangler containers instances` and `npx wrangler containers ssh <INSTANCE_ID>` (containers run as root), then set `ssh.enabled: false` again.

## License

MIT License. Portions derived from [**hermes-flare**](https://github.com/carimura/hermes-flare) by Carter Morgan (Apache License 2.0): the R2 squashfs backup/restore pattern and `/opt/hermes-install` vs. `/home/hermes` separation. See repository license files.
