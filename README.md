# Agent Flare

Runs a private [Hermes Agent](https://hermes-agent.nousresearch.com/) for each person on your team, on Cloudflare, in the browser. Nothing to install on a laptop.

```
Browser ── HTTPS ──▶ Cloudflare Access ──▶ Worker ──▶ that user's Sandbox ──▶ Hermes webapp :9120
                                             │               │
                                             │               └─ squashfs snapshots ──▶ R2
                                             └─ per-user secrets, encrypted ─────────▶ KV
```

- **One hostname, one container per person.** The Worker verifies the Access JWT and routes on the Access user ID. No request parameter can reach another user's container.
- **HTTPS for the browser; Hermes on its default port inside.** Browsers use 443 at Cloudflare, where TLS ends. Hermes listens on 9120, plain HTTP, in the container. Containers have no public ingress, so the Worker's Access-verified path is the only way in. Keep `workers_dev` and `preview_urls` off so every request arrives through Access.
- **One login.** A small Hermes auth provider trusts the identity the Worker verified, so users never see a second sign-in.
- **Containers sleep when idle and wake on the next request.** A starting page shows while state comes back.
- **State survives.** Snapshots go to R2 every 10 minutes while in use and on every stop. Restores are verified, and a bad backup never replaces a good one.
- **Inference ready on first launch.** A template assigned by email, Access group or domain gives a user a working provider and model, with nothing to set up.

For people using it: [the user guide](docs/USER-GUIDE.md).

## How state works

Container disks are ephemeral, so a user's Hermes home (`/home/hermes/.hermes`) is rebuilt on every boot.

**Boot.** Hermes waits behind a gate while the Worker hydrates the home:

1. Restore the newest backup into a scratch directory, verify it (file count, bytes, SQLite `quick_check` on Hermes' own databases), and swap it into place. Only proof of corruption falls back to an older backup. A transient failure retries the newest, because falling back would let a new snapshot outrank it for good.
2. Decrypt the user's secret files from KV.
3. Apply their template (first launch), managed config and environment, and select an inference provider.
4. Open the gate. Hermes starts, and snapshots are allowed from this point on.

If backups exist and none can be restored, **the container doesn't start**. The user sees an error, and the backups stay as they are. Starting empty would soon snapshot an empty home over their history.

**Snapshot.** `container/af_state.py` builds a staged copy first: SQLite through its backup API (consistent even while Hermes writes), without Hermes' logs and caches, without secrets. The SDK archives that copy. What counts as a secret is Hermes' own list of credential stores, at the home's root and inside each profile. Those files are encrypted into KV separately. **A backup can still hold plaintext credentials:** `config.yaml`, chat history, memories and `workspace/` go in as they are. Treat the bucket as sensitive. KV holds about 12 MB per user; past that the largest files, usually browser data, are left out and logged.

Hydration, snapshots and pruning for a user run one at a time inside their Durable Object.

**Sleep.** When a container idles past `SLEEP_AFTER`, it takes a final snapshot and stops. If the snapshot fails it stays up and retries, up to three idle cycles. The snapshot cron skips containers with no activity since their last snapshot, so it doesn't hold them awake. An open tab alone doesn't count as activity once the status chip is reporting; see "Keeping a container awake".

R2 layout:

```
users/<sub>/backups-index.json   restore source of truth
backups/<id>/data.sqsh           snapshot archive
backups/<id>/meta.json           snapshot metadata
active/<sub>                     marker: this user may have a running container
config/assignments.json          who gets which template
templates/<name>/...             templates
```

Retention (`src/prune.ts`) keeps recent snapshots densely and older ones sparsely, and never deletes the newest.

## Secrets

| Where | What |
|---|---|
| Worker Secrets | `MASTER_KEY`, `CLOUDFLARE_AI_API_TOKEN`, and secrets listed in the `TEMPLATE_SECRETS` var, which templates can reference as `$NAME`. Provider credentials reach a user's `.env` only, on each boot; they stay out of snapshots |
| KV, encrypted | Each user's secret files; admin prefills. AES-256-GCM, key derived from `MASTER_KEY` and bound to the KV key |
| Derived, never stored | Per-user sign-in secrets, via HKDF from `MASTER_KEY` |

A Worker holds at most 128 secrets and vars (64 on the free plan), so per-user values can't live in Worker Secrets. This design has no such cap on users. **Back up `MASTER_KEY`**: losing or rotating it makes everything sealed in KV unreadable.

## Config templates

A template's main job is to pre-fill inference providers, so a user's first launch can already answer.

```
templates/<name>/template.json     what to apply
templates/<name>/files/...         files copied into the Hermes home on first launch
```

`template.json`:

| Key | Applies | Who wins |
|---|---|---|
| `providers` | Every boot, for keys and the selected model only. Nothing from here is written into config.yaml | The template, per provider name |
| `files` | First time the user gets this template, if the file doesn't exist | The user, afterwards |
| `config_defaults` | First launch, or when first assigned this template | The user, afterwards |
| `config.yaml` (`templates/<name>/config.yaml`) | Seeds a new account once. Each account's own copy, in R2, is then the only one that counts; edit it on the account's page | The account |
| `env` | Every boot; `"$NAME"` reads Worker secret `NAME` if `TEMPLATE_SECRETS` lists it. Removed from `.env` when dropped from the template | The template |

Agent Flare's own `webapp` and `dashboard.trusted_proxies` keys always win, so a template can't change the port or public URL.

### Providers

Each entry in `providers`:

| Field | |
|---|---|
| `name` | Lowercase letters, digits and dashes. Not a Hermes built-in such as `openrouter`, which would route to the built-in instead |
| `mode` | `api_token`: credential is the Worker secret `CLOUDFLARE_AI_API_TOKEN`, shared by everyone, with requests tagged per user. `user_env`: credential comes from the user's `.env` |
| `base_url` | An `https://` OpenAI-compatible endpoint. For AI Gateway: `https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/compat` |
| `key_env` | The `.env` variable holding the credential |
| `gateway_id` | `api_token` only. Validated, but not sent: config.yaml comes from the role's document |
| `model` | The model to select. Defaults to the first of `models` |
| `models` | Model IDs (optional `context_length` and `max_length`). Validated and used for first-boot default selection fallback, not written to `config.yaml` |
| `api_mode`, `discover_models` | Optional; defaults `chat_completions`, `false` |
| `extra_headers` | Optional. Validated, but not sent: put request headers in the role's config.yaml. A header carrying a credential must read it as `"Bearer ${VAR}"`, with `VAR` set through `env` |

**Selection.** Hermes uses only the selected provider, so listing one isn't enough. On every boot, if the user has no model selected, the first provider whose `key_env` has a value is selected. A choice the user makes in Hermes is never replaced. A selection Agent Flare made moves on if its credential is withdrawn.

**A missing secret** never stops a container. That provider is skipped, the next one with a credential is selected, and if none has one, Hermes opens on its own "connect a provider" setup. Nothing is selected that couldn't answer. `/__af/admin/users` shows each user's `config.inference` (`selected`, `missing`) and `config.warnings`, by variable name only. Once the secret is set, the provider is selected at that user's next boot.

Three ways to supply a credential:

| Credential | Provider | Set it with |
|---|---|---|
| Shared, Cloudflare | `mode: "api_token"` | `npx wrangler secret put CLOUDFLARE_AI_API_TOKEN` |
| Shared, any other | `mode: "user_env"`, plus `"env": {"KEY_ENV": "$NAME"}` | `npx wrangler secret put NAME`, and add `NAME` to `TEMPLATE_SECRETS` |
| Per user | `mode: "user_env"` | The admin prefill below, or the user in Hermes |

See `templates/example/` and `templates/assignments.example.json`. Your real templates are gitignored, because this repo may be public. They hold no secrets, only references.

```bash
cp -r templates/example templates/mine                 # replace each YOUR_ value
node scripts/templates.mjs check templates/mine        # validate, refuse placeholders and secrets, list secrets needed
node scripts/templates.mjs push templates/mine         # upload
node scripts/templates.mjs assign assignments.json     # who gets what
```

`check` needs Node 22.18 or later. Assignment order: exact email, then Access group, then email domain, then `default`.

To set a personal value before someone's first login, such as their own API key:

```bash
curl -X PUT https://agents.example.com/__af/admin/prefill/someone@example.com \
  -H "cookie: CF_Authorization=$TOKEN" -d '{"OWN_PROVIDER_API_KEY": "..."}'
```

It's used only while the user hasn't set that variable themselves.

## Optional: a private inference endpoint

Deployments that run their own OpenAI-compatible inference server (Ollama, vLLM, llama.cpp, LM Studio) can give every user's Hermes a second endpoint with no public hostname: a [Workers VPC Service](https://developers.cloudflare.com/workers-vpc/) aimed at the box through your existing `cloudflared` tunnel. Set `AF_LOCAL_INFERENCE_SERVICE_ID` at render time (or add the `vpc_services` block to your `wrangler.jsonc` by hand) and point a `config.yaml` provider at `http://local-inference.internal/v1`. Unset, nothing changes. Setup steps and the config snippet: [ONBOARDING.md](ONBOARDING.md#optional-a-private-inference-endpoint-workers-vpc).

## Admin screens

`/__af/admin` is a server-rendered admin UI for people in `ADMIN_EMAILS` (which is a Worker variable and cannot be changed from the UI). Its navigation bar covers **Users**, **Roles**, **Audit**, and **Theme**:

- **Users (`/__af/admin`):** every user who has logged in or has backups, showing container status, backup count, role, selected provider, and whether changes are waiting for next boot, plus an optional **Containers awake at once** limit (`0` for no limit, checked only when starting a container).
- **User detail (`/__af/admin/u/<sub>`):**
  - **Container:** live awake/asleep/stopped state and idle or lease countdown, **Keep awake** (1 or 2 hours), and **Stop, saving first**.
  - **Backups:** list of backups with size and verification status, plus streaming `.sqsh` downloads from R2 (recorded in the audit trail; a download holds that person's chats and files, and any passwords or keys in them).
  - **`config.yaml` (`/__af/admin/u/<sub>/config`):** view, edit, upload (strips BOM/CRLF), or download the account's R2 `config.yaml`. Inline credentials are refused (reference `.env` via `key_env` instead). Each account's `config.yaml` is written into its container on every start; admin edits snapshot and restart a running container, and Hermes's own changes (such as `/model`) are copied back to R2 at each snapshot.
  - **Effective config, keys & per-user `.env`:** resolved role and precedence (`per-user override > assigned role > group, domain, and default assignments`), write-only sealed provider keys (`user > role > Worker secret`), and write-only sealed per-user `.env` variables (useful even without a role).
  - **Role, overrides & Apply now:** assign or clear a direct role, set per-user overrides (role, gateway name, default model), or click **Apply now** to snapshot and restart on next visit (if the snapshot fails, the container stays up and nothing changes).
- **Roles (`/__af/admin/roles`):** roles are backed by the same R2 templates as `scripts/templates.mjs`. From here you can list and create roles, pre-assign users by email before their first login, edit a role's provider key / first-boot default model and seed `config.yaml` (`/__af/admin/roles/<role>/config`), or edit the **Base `config.yaml` and shared `.env` variables** (`/__af/admin/base-config`) used to seed accounts without a role `config.yaml` and inject shared `.env` keys for everyone. Only provider keys and the first-boot default model come from a role's provider settings — models shown in Hermes's picker, endpoints, gateway names, and headers are configured in `config.yaml`. Roles make setup easy and aren't access limits: provider keys live in each user's `.env`, so their agent can use whatever the key allows.
- **Audit (`/__af/admin/audit`):** append-only log of the newest 100 admin actions, recording timestamps, actors, actions, targets, and non-secret details (never key or `.env` values).
- **Theme (`/__af/admin/theme`):** per-browser cookie-backed dark theme selector (`Ember`, `Lantern`, or custom `#rrggbb` colors with contrast warnings).

Keys and `.env` values are write-only and sealed in KV; screens show only whether one is set and when it changed. Non-`config.yaml` changes apply at the user's next boot (or immediately via **Apply now**), and the Users screen shows who is waiting. A role's default model follows a role change only if the user hasn't picked their own, and `config_defaults` applies once and is then the user's.

New homes start in dark mode, through Hermes's own preferences file. A user can change it, and a choice they've made is never replaced.

## Keeping a container awake

A chip in Hermes's status bar shows the container's state. It's an ordinary Hermes desktop plugin (`container/desktop-plugins/agent-flare/plugin.js`), copied into the home at boot; if it fails, there's no chip and the fallback below applies. It shows a dot and the minutes until the next stop, such as `● 12m`: green while you're active or on a lease, orange when idle, and red for `● Stopped, tap to restart`. A tap offers Keep awake 1 hour, Keep awake 2 hours, and Stop.

- **Idle is 100% chip led.** The chip reports a tap, a keystroke, a page load, and an agent mid-turn (Hermes's `busyBySession`), at most once a minute. Nothing else counts: not requests, polling, sockets or webapp writes. A container gets 30 minutes (`SLEEP_AFTER`) when it starts, so a chip that never reports means a stop 30 minutes later. The time is kept in Durable Object storage, because the object can restart while its container keeps running. The SDK's alarm loop checks it, up to 3 minutes late.
- **If the page closes while an agent works,** reports stop, and the container stops about 30 minutes later, ending the turn. Keep awake holds it up without a page.
- **The lease lives in the Durable Object.** Only a tap renews it, 1 or 2 hours from that tap and no other value. At its end, within 5 minutes, the snapshot cron saves and stops the container, even with a tab open. The chip warns for the last 10 minutes.
- **12-hour backstop.** A container stops `FORGOTTEN_TAB_CAP_HOURS` (default 12) after the last real tap or keystroke, even with an agent still busy.
- **Only a person starts a container.** An open tab's API calls and socket retries get a 503 and can't wake it; left alone, they did within seconds. Reloading the page does, which is what a tap on `Stopped, tap to restart` does. After a lease or cap ends, or a tap on Stop, loading the page offers a Wake button first.
- **Stop** takes a snapshot first. If that fails, the container stays up.

A running agent turn ends when the container stops.

## Cross-site writes: a required WAF rule

The Worker doesn't check where a write came from. **Add this custom WAF rule on your hostname before deploying, action Block:**

```
(starts_with(http.request.uri.path, "/__af/") and not http.request.method in {"GET" "HEAD"} and any(http.request.headers["sec-fetch-site"][*] in {"cross-site" "same-site"}))
```

Without it, another site can make a logged-in user's browser send writes to `/__af/*`, such as Stop or an admin change. It relies on the browser's `Sec-Fetch-Site` header.

## Routes

Everything is behind Access. Anything not listed goes to the caller's Hermes webapp.

| Route | Does |
|---|---|
| `GET /__af/status` | Wakes the caller's container; reports its state |
| `POST /__af/snapshot` | Snapshots the caller's container |
| `POST /__af/stop` | Final snapshot, then stop |
| `GET /__af/lease` | The chip's read: state and when it stops. Can't wake a container |
| `POST /__af/lease` | `{"hours": 1 or 2}`: keep awake |
| `POST /__af/lease/stop` | Snapshot, then stop until woken |
| `POST /__af/activity` | The chip reporting a tap or keystroke |
| `POST /__af/wake` | Allow it to start again |
| `/__af/admin` | Admins: the screens above |
| `GET /__af/admin/users` | Admins: all users, their backups, and their selected inference provider |
| `POST /__af/admin/users/:sub/{stop,snapshot,prune}` | Admins: act on a user |
| `PUT /__af/admin/prefill/:email` | Admins: pre-set a user's `.env` values |

Admins are listed in the `ADMIN_EMAILS` var.

## Deploying

See [ONBOARDING.md](ONBOARDING.md) for full setup and deployment options:

- **GitHub Actions (`.github/workflows/deploy-prod.yml`):** manual `workflow_dispatch` production deploys gated by a `production` GitHub Environment (required reviewer, `main` branch policy, and Environment Secrets). See [From GitHub Actions](ONBOARDING.md#from-github-actions).
- **Workers Builds or local CLI:** initial bootstrap or manual deploys via `scripts/render-wrangler.mjs` and `wrangler deploy`.

## Debugging a container

SSH is off: the config sets `ssh.enabled` to `false`, and the image has no SSH server. Use `npx wrangler tail` and the admin user page first.

To open a shell, follow Cloudflare's [SSH guide](https://developers.cloudflare.com/containers/guides/ssh/), with the settings in the [Wrangler SSH reference](https://developers.cloudflare.com/workers/wrangler/configuration/#ssh):

1. In your Wrangler config, set `containers[0].ssh.enabled` to `true` and add your key. Only `ssh-ed25519` keys work:
   ```jsonc
   "ssh": { "enabled": true },
   "authorized_keys": [{ "name": "you", "public_key": "ssh-ed25519 AAAA..." }]
   ```
2. Deploy, and make sure the container is running. SSH won't start a stopped one, and a session won't keep one awake.
3. Find the instance with `npx wrangler containers instances`, then connect with `npx wrangler containers ssh <INSTANCE_ID>`.

The guide doesn't say whether an image needs its own SSH server. If the connection fails, try adding `openssh-server` to the `Dockerfile` and starting `sshd` in `start-hermes.sh`.

Containers run as root, so a shell can read that user's `.env`, chats and credentials. Keep `"enabled": false` in the config when you're done: Cloudflare's docs and Wrangler's schema disagree on the default, so don't just delete the line.

## Testing

```bash
npm test                      # Worker unit tests
tests/container/run.sh        # clean image, real webapp behind a simulated proxy, a chat turn to a stub provider, state round trip
node tests/e2e/run.mjs        # wrangler dev: Worker, Durable Object, container, local R2 and KV
```

The end-to-end test simulates Access with a locally generated signing key. It covers every route refusing absent, forged, wrong-audience, wrong-issuer and expired tokens, isolation between users, the starting page, WebSockets, templates, provider selection with and without its secret, restore after stop, fallback from corrupt backups, failing closed when every backup is bad, and idle sleep. It can't cover real Access login, production R2 or production container timing.

The Hermes version is pinned in the `Dockerfile` (`HERMES_COMMIT`), because the sign-in provider uses Hermes internals. Rerun `tests/container/run.sh` when bumping it.

## Limits

- A container sleeping means Hermes' own scheduled jobs and messaging gateways don't run. Raise `SLEEP_AFTER` for those, at higher cost.
- If the status chip isn't running, a forgotten open tab keeps a container up until the cap.
- Only the Hermes home survives a restart. Agents default to working in `<home>/workspace` for that reason. Files elsewhere in the container, such as `~/.gitconfig` for the OS user, are lost; `terminal.home_mode: profile` in `config.yaml` keeps those under the home too.

## License

This project is licensed under the MIT License.

Portions of this project are derived from [**hermes-flare**](https://github.com/carimura/hermes-flare) by Carter Morgan, which is licensed under the Apache License, Version 2.0. Specifically:

- The R2-backed squashfs state persistence pattern (`createBackup` / `restoreBackup`)
- The separation of install path (`/opt/hermes-install`) from mutable state (`/home/hermes`)

The Apache License, Version 2.0 applies to those derived portions. A copy of the Apache 2.0 license is included in this repository for compliance. All original work in this project is licensed under MIT.

We gratefully acknowledge the hermes-flare project for demonstrating Cloudflare Sandbox persistence patterns that inform this implementation.
