# Plan: Remove Model Picker Insertion Remnants

- **Date:** 2026-12-10
- **Repository:** `/workspace/projects/agent-flare/dev-agent-flare` (GitHub: `nutmegitconsulting/dev-agent-flare`)
- **Proposed branch:** `remove/model-picker-insertions`
- **Proposed base:** `origin/main` (`7fc355b` — `Merge pull request #4 from nutmegitconsulting/ci/secrets-only-workflow`)
  - **Why `origin/main` (not local `main` or waiting on `ci/secrets-only-workflow`):**
    - Current checkout `ci/secrets-only-workflow` (`c4a0837`) is **already merged** into `origin/main` (`7fc355b`), and `git diff origin/main..HEAD` is empty. Moreover, `c4a0837` only modified `.github/workflows/deploy-dev.yml`, so there is zero file overlap with Worker, admin, test, or doc changes.
    - Local `main` (`93607e2`) is **10 commits behind** `origin/main` (missing PRs #1–#4, including the dev deploy workflow, lockfile sync, and `upstream/main` sync with `local-inference`).
    - **Recommended command:** `git fetch origin && git checkout -b remove/model-picker-insertions origin/main` (and fast-forward local `main` to `origin/main`).

---

## 1. Background

Agent Flare originally customized Hermes's model picker by injecting synthetic model names and `model_aliases` into each user's `config.yaml` at boot. After an initial Hermes-plugin attempt (`10fdb42`) was reverted (`788e99b`), commit `e49dff8` implemented picker marks through plain `config.yaml` `custom_providers` + `model_aliases` backed by a shared R2 file (`config/model-tiers.json`), admin role-form mark parsing/saving, and tier-aware config fingerprinting. Subsequent commits refined the format: dropping spaces (`75c44aa`), switching to cost marks `..$` / `.$$` / `$$$` / `*$$$` (`fd204e6`), adding display names, `CF` prefixes for `@cf/*`, and context lengths like `$$$ Claude Haiku 4.5 (200k)` (`b07ac3a`), and replacing spaces with Braille Blank `U+2800` so Hermes's running-session pick parser wouldn't split on whitespace (`a15aeb4`).

That entire approach was abandoned when Agent Flare moved to raw per-account `config.yaml` documents stored in R2 (`src/userconfig.ts`): commit `1aba738` removed `customProviders` and `modelAliases` generation from `renderProviders()` and removed `config_managed` merging from `container/af_state.py`, and commits `1386866`, `01949d5`, and `96a1a13` completed raw YAML persistence, layout preservation, base/role seeding, and admin upload/download. However, the surrounding picker/tier machinery—dead label helpers, live R2 `config/model-tiers.json` reads/writes, fingerprint hashing of tiers, admin "Models in the picker" forms/help text, CLI `tiers` upload, stale docs, and outdated e2e/container fixtures—was left behind.

---

## 2. Current State Inventory

### 2.1 Dead Code (exists, compiles, never produces runtime output)

| Location | What exists | Why it is dead |
|---|---|---|
| `src/providers.ts:21-22` | `ProviderModelInfo.name?: string` ("Shown in the picker. Never sent to the API.") | Never read by `renderProviders()`; only validated at `src/providers.ts:141-145` and round-tripped in `src/admin.ts:651,696`. |
| `src/providers.ts:65-74` | `modelLabel()` and `contextText()` (with `CF` prefix and `U+2800` replacement) | Zero callers anywhere in `src/` or `tests/` since `1aba738`. |
| `templates/model-tiers.example.json:1-16` | Example tier map (`low`/`medium`/`high`/`premium`) | No code consumes `config/model-tiers.json` to alter `config.yaml`. |
| `.gitignore:18` | `!templates/model-tiers.example.json` | Negation tracking the obsolete example file. |

### 2.2 Live Code (still executes at runtime, though nothing reaches `config.yaml` or the picker)

| Location | What exists | Live effect today |
|---|---|---|
| `src/providers.ts:52-58` | `ModelTier`, `ModelTiers`, `TIER_MARKS` (`..$`, `.$$`, `$$$`, `*$$$`) | Imported by `src/admin.ts`, `src/effective.ts`, `src/templates.ts`. |
| `src/providers.ts:141-145` | `info?.name` regex validation inside `validateProviders()` | Still rejects templates whose `models[id].name` fails `/^[\w .+()-]{1,64}$/`. |
| `src/providers.ts:5-13` | File doc comment claiming `providers` turns into `config.yaml` `custom_providers` and `cf-aig-*` headers | Stale comment contradicting `renderProviders()` at line 175. |
| `src/templates.ts:22,147-153` | `TIERS_KEY = "config/model-tiers.json"` and `loadTiers(bucket)` | Issues an R2 `GET` on every container boot (`sandbox.ts:295`) and on admin user/role loads (`admin.ts:203,650,715`). |
| `src/effective.ts:10,83-94` | `configFingerprint(effective, keys, tiers)` hashes `tiers: shown` | Actively feeds the DO's `config-status.fingerprint` and admin "Change waiting for next boot" badge. |
| `src/effective.ts:18-19,54-58` | `UserOverride.models` ("Replaces the role's list of models shown in the picker") and `applyOverride()` | Replaces `next.models` (never written to `config.yaml`), gates `override.default_model` behind `in next.models`, and changes `configFingerprint`. |
| `src/sandbox.ts:28,295,299-300` | Imports `loadTiers`, fetches R2 `config/model-tiers.json` on every boot, passes `tiers` to `configFingerprint` | Unnecessary R2 read per boot; couples boot fingerprint to unused tiers. |
| `src/admin.ts:8-9,25,28,41-50` | Doc comment, `TIER_MARKS`/`ModelTier`/`ModelTiers`/`loadTiers`/`TIERS_KEY` imports, `MARK_INPUT`, `splitMark()`, `mark()` | Parses and renders tier marks on admin forms. |
| `src/admin.ts:192,200,203,206` | `UserView.tiers`, `readUser()` calls `loadTiers()` and passes `tiers` to `configFingerprint` | Extra R2 read per user on `/__af/admin` and `/__af/admin/u/:sub`. |
| `src/admin.ts:242-245,317` | `modelList(provider, tiers)` rendered under `<p>Models in the picker:</p>` on user page | Misleading UI: displays `template.json` models with tier marks, unrelated to `config.yaml`. |
| `src/admin.ts:364-365,371,454,457-462` | User override form's `"Models in the picker, one per line"` textarea + `splitMark` parsing + save | Misleading UI: writes `override.models` to R2, which never reaches Hermes's picker. |
| `src/admin.ts:565,567,569-570` | Roles index intro ("sets which models people see in the picker") and `Models` count column | Misleading UI copy/column. |
| `src/admin.ts:650-651,666-669` | Role form `loadTiers()`, `mark model-id context-length display name` textarea/label, and `Marks:` help paragraph | Misleading UI claiming marks/display names/context lengths appear in the picker. |
| `src/admin.ts:688-697,715-719` | Role form `POST` parses marks/context/display name and writes `config/model-tiers.json` + audits `tiers.save` | Actively writes dead R2 config and audit entries on role save. |
| `scripts/templates.mjs:6,93-97,99` | `tiers <file>` CLI subcommand | Still validates and uploads `config/model-tiers.json` to R2. |

### 2.3 Docs, Tests, and R2 Artifacts

- **Docs:**
  - `README.md:96` (`models` field description), `README.md:140` ("Roles set which models appear in the picker..."), `README.md:148-152` (three paragraphs documenting `..$`/`.$$`/`$$$`/`*$$$`, `config/model-tiers.json`, `scripts/templates.mjs tiers`, `CF`, `U+2800`, blended price cutoffs).
  - `docs/USER-GUIDE.md:81,83-92` (screenshot `docs/images/models.png` with older marks + cost-mark table and explanation).
  - `PLAN.md:31,37-38,60,146,172,420,426-433,458` (frozen historical handoff log; last updated `0d65585` on 2026-11-06, untouched by subsequent raw-config commits).
  - `ONBOARDING.md`: **Verified clean** — zero references to tiers, marks, `model-tiers`, or picker insertions.
- **Tests:**
  - `tests/worker/templates.test.ts`: **Already cleaned in `1aba738`** (zero tier/label/alias tests remain; line 92 uses `models: { m1: { context_length: 10 } }`).
  - `tests/worker/admin-model.test.ts:72-79`: Tests `applyOverride` with `{ models: ["a", "c"] }` and `default_model` constrained to `models`. Lines 114, 165-169 already call `configFingerprint` with 2 arguments.
  - `tests/e2e/run.mjs:168-169,316,322,410-412`: Uploads `config/model-tiers.json`, posts `$$$ big 2000` to role form, posts XSS payload to `override.models`, and asserts `$$$\u2800big\u2800(2k)` + `alice-gw` + `big` in `config.yaml` (lines 410 & 412 are **already failing** since `1aba738`).
  - `tests/container/run.sh:47-51,109-121`: `PROVIDER` fixture includes 4 `U+2800` model entries + `model_aliases`, and `== tier marks in model names` runs 4 live chat turns testing them.
- **Container code verified clean:**
  - `container/af_state.py`: **Confirmed zero picker/tier/alias insertion code remains.** `config_managed` merging was removed in `1aba738` and raw `config.yaml` layout preservation was finished in `1386866`. (`_seed_ui_preferences` for dark mode and `_select_provider` for first-boot default selection remain and are unrelated to picker insertion.)
  - `tests/container/test_af_state.py`: **Confirmed clean** (zero picker/tier/alias references).
  - `tests/container/chat_sim.py`: **Confirmed clean** (`PICK` / `config.set` logic was already removed).
- **R2 artifacts:**
  - `config/model-tiers.json` in existing buckets (e.g., dev `agents-dev.hermes-test.app` bucket and upstream prod bucket).
  - Existing `config/overrides/<email>.json` objects that may still hold a `"models": [...]` array, and `templates/<role>/template.json` objects that may still hold `"name"` on `models` entries.

---

## 3. Resolution of Key Open Questions

| # | Question | Recommendation & Rationale |
|---|---|---|
| **a** | **`ProviderModelInfo.name` and `context_length`:** keep or remove? | **Remove `name` (and its validation at `src/providers.ts:141-145`); keep optional `context_length?: number` and `max_length?: number` as passive metadata.** `name` was added solely for `modelLabel()` in `b07ac3a`; removing it and its validator ensures legacy `"name"` fields in existing R2 `template.json` files are harmlessly ignored rather than rejected. `context_length` and `max_length` are Hermes-native fields present in `templates/example/template.json` and unit tests (`templates.test.ts:92`, `admin-model.test.ts:38`), so keeping them optional avoids unnecessary schema churn while adding a comment that `renderProviders()` does not write them into `config.yaml`. |
| **b** | **`UserOverride.models` and `applyOverride`'s `models` handling:** remove or keep? | **Remove `UserOverride.models` from `src/effective.ts` and the admin override form (`src/admin.ts`).** Today `override.models` NEVER reaches `config.yaml` or Hermes's model picker; its only live side effects are misleading UI display and silently blocking `override.default_model` whenever the chosen default isn't duplicated in `next.models`. Removing `override.models` and simplifying `src/effective.ts:58` to `if (override.default_model) next.model = override.default_model;` makes per-user `default_model` actually work for any model in the user's `config.yaml`, while harmlessly ignoring any legacy `"models"` key already stored in R2 `config/overrides/<email>.json`. *(Keep `GatewayProviderEntry.models` in `providers.ts` / `template.json` for schema compatibility with `scripts/templates.mjs` and existing templates, but remove the misleading "Models in the picker" textarea from the role form—see Section 5.)* |
| **c** | **`configFingerprint` signature:** remove `tiers` parameter? | **Yes — change to `configFingerprint(effective: Effective, keys: unknown = null)` and drop `tiers` from the hashed payload.** This changes the SHA-256 digest once for all existing accounts, causing a harmless, one-time `"Change waiting for next boot"` display badge in the admin UI until each container's next boot. It triggers no automatic restarts and saves an R2 `GET` on every boot and admin page load. |
| **d** | **R2 cleanup (`config/model-tiers.json`):** delete or leave? | **Leave deletion out of code; treat it as a manual operator step.** Leaving the inert object in R2 during rollout on `agents-dev.hermes-test.app` (and later prod) is completely safe and preserves clean rollback. Once verified, the operator can delete it manually with `npx wrangler r2 object delete <bucket>/config/model-tiers.json --remote`. |
| **e** | **`mark` / `U+2800` handling:** survive anywhere (e.g., tests)? | **Remove everywhere, including `tests/container/run.sh`.** The `U+2800` hack existed solely because Agent Flare injected multi-word picker aliases. Keeping 4 extra live chat turns in `tests/container/run.sh` tests an abandoned workaround; first-launch inference is already covered by `== inference on first launch` (`tests/container/run.sh:98-107`). |
| **f** | **Branch base:** `origin/main` vs `ci/secrets-only-workflow`? | **Branch from `origin/main` (`7fc355b`).** PR #4 (`ci/secrets-only-workflow`) is already merged into `origin/main`, trees are identical, and it only touched `.github/workflows/deploy-dev.yml` (zero overlap). Do not branch from stale local `main` (`93607e2`). |

---

## 4. Proposed Changes (Ordered Commit Checklist)

### Commit 1 — Remove tier/label machinery from Worker core (`providers`, `templates`, `effective`, `sandbox`)
- **`src/providers.ts`**
  - Lines `5-13`: Update file doc comment so it no longer claims `providers` turns into `config.yaml` `custom_providers` entries or `cf-aig-*` headers (align with `renderProviders()` at line 175).
  - Lines `18-23`: Remove `name?: string` and its picker doc comment from `ProviderModelInfo`; add a brief comment noting `context_length`/`max_length` are optional metadata not written to `config.yaml`.
  - Lines `52-74`: Delete `ModelTier`, `ModelTiers`, `TIER_MARKS`, `modelLabel()`, and `contextText()`.
  - Lines `141-145`: Delete the `info?.name` validation loop in `validateProviders()`.
  - *(Kept: `validateProviders()` non-empty `models` check, `e.model in e.models` check, and `renderProviders()` credential + `candidates` logic — still live for `.env` injection and first-boot default selection.)*
- **`src/templates.ts`**
  - Line `22`: Remove `type ModelTiers` from `./providers` import.
  - Lines `147-153`: Delete `TIERS_KEY` and `loadTiers()`.
- **`src/effective.ts`**
  - Line `10`: Remove `type ModelTiers` from `./providers` import.
  - Lines `18-19`: Remove `models?: string[]` and its picker doc comment from `UserOverride`.
  - Lines `54-58`: Remove the `if (override.models?.length)` block in `applyOverride()`; simplify line 58 to `if (override.default_model) next.model = override.default_model;`.
  - Lines `83-94`: Change `configFingerprint(effective: Effective, keys: unknown = null)` signature; remove `shown` calculation (line 85) and `tiers: shown` from the JSON payload (line 88).
- **`src/sandbox.ts`**
  - Line `28`: Remove `loadTiers` from `./templates` import.
  - Line `295`: Delete `const tiers = await loadTiers(env.BACKUP_BUCKET);`.
  - Lines `299-300`: Remove the third `tiers` argument from `configFingerprint(...)`.

### Commit 2 — Remove picker lists, tier marks, and `tiers.save` from Admin screens (`src/admin.ts`)
- **`src/admin.ts`** (see Section 5 for exact line-by-line UI inventory):
  - Remove imports (`TIER_MARKS`, `ModelTier`, `ModelTiers`, `loadTiers`, `TIERS_KEY`) and helpers (`MARK_INPUT`, `splitMark()`, `mark()`, `modelList()`).
  - Remove `tiers` from `UserView` and `readUser()`, and pass 2 args to `configFingerprint()`.
  - Remove `"Models in the picker:"` block from user detail page (`GET /u/:sub`) and replace with boot default model + pointer to `config.yaml`.
  - Remove `"Models in the picker, one per line"` textarea from user override form (`GET /u/:sub`) and `models` parsing/saving from `POST /u/:sub/override`.
  - Update Roles index copy and `Models` column (`GET /roles`).
  - Remove `loadTiers()`, `p-models` picker textarea/label, and `Marks:` help paragraph from `GET /roles/:name`; remove mark/length/name parsing and `TIERS_KEY` write / `tiers.save` audit from `POST /roles/:name`.

### Commit 3 — Remove CLI `tiers` subcommand and example tiers file
- **`scripts/templates.mjs`**
  - Line `6`: Remove `tiers <file>` usage comment.
  - Lines `93-97`: Delete the `else if (command === "tiers" && target)` branch.
  - Line `99`: Update usage error string to `usage: templates.mjs push <dir> | assign <file> | check <dir> [--bucket NAME]`.
- **`templates/model-tiers.example.json`**: Delete file.
- **`.gitignore`**
  - Line `18`: Delete `!templates/model-tiers.example.json`.

### Commit 4 — Update tests (Worker, container, e2e)
- **`tests/worker/admin-model.test.ts`**: Update `overrides` describe block (`lines 72-79`) to reflect removal of `UserOverride.models` and unrestricted `default_model` override; add/keep `configFingerprint` checks.
- **`tests/worker/templates.test.ts`**: Verify existing tests still pass; add a regression assertion confirming extra legacy fields (e.g., `name`) on `models[id]` are accepted without error.
- **`tests/container/run.sh`**: Remove `U+2800` model keys and `model_aliases` from `PROVIDER` (`lines 47-51`) and delete `== tier marks in model names` (`lines 109-121`).
- **`tests/e2e/run.mjs`**: Delete `config/model-tiers.json` setup (`lines 168-169`), update role/override form submissions (`lines 316, 319, 322, 391, 421`), and replace stale picker/alias assertions (`lines 409-412`) with assertions matching raw `config.yaml` + default model selection behavior.

### Commit 5 — Update documentation
- **`README.md`**:
  - Line `96`: Clarify `models` in `template.json` is validated and used for default selection fallback, not written to `config.yaml` (matching lines 94 and 98).
  - Line `140`: Rewrite role description to drop "which models appear in the picker".
  - Lines `148-152`: Delete the three cost-mark / `config/model-tiers.json` / `U+2800` / pricing cutoff paragraphs; replace with one concise sentence pointing to each account's / role's / base `config.yaml` for model picker entries.
- **`docs/USER-GUIDE.md`** & **`docs/images/models.png`**:
  - Lines `81, 83-92`: Remove the cost-mark explanation, cost-mark table (`..$`/`.$$`/`$$$`/`*$$$`), and stale screenshot reference (`images/models.png`, which shows older tier marks); delete `docs/images/models.png` (or replace later with a clean screenshot). Keep lines `77-79` ("Tap the small arrow in the box where you type. You'll see a list of models. Tap one to use it.").
- **`PLAN.md`**: Leave dated 2026-11-05/06 historical handoff entries untouched (consistent with repo practice since `0d65585`), or optionally add a 1-line note under line 31 that `scripts/templates.mjs tiers` and `config/model-tiers.json` were removed. Do **not** edit `plans/`.

---

## 5. Admin Screen Specifics (`src/admin.ts`)

| Location | Current UI / Code | Action & Replacement |
|---|---|---|
| `src/admin.ts:8-9` | File comment: *"Roles set which models appear in the picker and the default."* | Rewrite: roles supply provider credentials, `.env` values, a first-boot default model, and an optional seed `config.yaml`; picker models live in `config.yaml`. |
| `src/admin.ts:25,28` | Imports `TIER_MARKS`, `ModelTier`, `ModelTiers`, `loadTiers`, `TIERS_KEY` | Delete these imports. |
| `src/admin.ts:41-50` | `MARK_INPUT`, `splitMark()`, `mark()` | Delete all three. |
| `src/admin.ts:192,200,203,206` | `UserView.tiers`, `loadTiers()`, `configFingerprint(effective, bootKeys, tiers)` | Remove `tiers` field, `loadTiers()` call, and 3rd argument to `configFingerprint`. |
| `src/admin.ts:242-245` | `modelList(provider, tiers)` helper | Delete helper. |
| `src/admin.ts:317` (User page `/u/:sub`) | `<p>Models in the picker:</p>${modelList(p, user.tiers)}` | Replace with: `<p>First-boot default model: <code>${e(p.model ?? Object.keys(p.models)[0] ?? "none")}</code>. Models shown in the picker are configured in <a href="${base}/config">config.yaml</a>.</p>` |
| `src/admin.ts:364-365` (User override form) | `<label for="o-models">Models in the picker, one per line</label>` + `<textarea id="o-models" name="models" ...>` | **Remove** label and textarea. Keep `o-role`, `o-gw`, and `o-default` (`Default model`), optionally adding a muted hint on `o-default`: *"Used only if the user hasn't picked one; to change models in the picker, edit `<a href="${base}/config">config.yaml</a>`."* |
| `src/admin.ts:371` (User page footer) | *"A model list and default make choosing easy, and they aren't access limits."* | Rewrite: *"A default model makes first launch easy, and isn't an access limit."* |
| `src/admin.ts:454,457-462` (`POST /u/:sub/override`) | Parses `body.models` via `splitMark`, validates `models` + `default_model in models`, saves `models` in `UserOverride` | Remove `models` parsing/saving and the `"The default model has to be in the list."` check; keep `if (default_model && !MODEL_RE.test(default_model)) return problem(...)`. |
| `src/admin.ts:565,567,569-570` (Roles index `/roles`) | Intro: *"A role sets which models people see in the picker, their default and the provider settings..."* + table column `<th>Models</th>` showing `count` | Rewrite intro to state roles manage provider keys, first-boot default model, and optional seed `config.yaml` (picker models come from `config.yaml`). Replace `<th>Models</th>` column with `<th>Default model</th>` showing `providers[0]?.model ?? Object.keys(providers[0]?.models ?? {})[0] ?? "none"`. |
| `src/admin.ts:650-651` (`GET /roles/:name`) | `const tiers = await loadTiers(...)` + `const lines = ...` formatting `mark + id + context_length + name` | Delete both lines. |
| `src/admin.ts:666-667` (`GET /roles/:name`) | `<label for="p-models">Models in the picker, one per line, as <code>mark model-id context-length display name</code>...</label>` + `<textarea id="p-models" ...>` | **Remove** label and textarea. Keep `<label for="p-default">Default model</label>` (`line 668`) and add `<p class="muted">Used only on first boot if the user has no model chosen. Models shown in the picker come from <a href="${base}/config">the role's config.yaml</a>.</p>`. *(Alternative if the user prefers keeping raw `template.json` model list editing: retain `p-models` as plain IDs only, without marks/lengths/names, labeled as template fallback IDs—not recommended because it duplicates `config.yaml`.)* |
| `src/admin.ts:669` (`GET /roles/:name`) | `<p class="muted">Marks: <code>..$</code> low, <code>.$$</code> medium, <code>$$$</code> high, <code>*$$$</code> far above the rest. ...</p>` | **Delete** entire paragraph. |
| `src/admin.ts:688-704` (`POST /roles/:name`) | Parses `field("models")` with `splitMark`, `length`, `name`; builds `marked` map; merges with `previous?.models` | Delete `splitMark` / `marked` / line-parsing loop. Validate `const model = field("model")` against `MODEL_RE` if present. Preserve `previous?.models ?? {}` and ensure `model` (if set) is present as a key (`...(model ? { [model]: previous?.models?.[model] ?? {} } : {})`) so `validateProviders()` continues passing for existing and new roles; if `!model && !Object.keys(models).length`, return `problem("Enter a default model.", back)`. |
| `src/admin.ts:715-719` (`POST /roles/:name` tiers save) | Reads `loadTiers`, writes `TIERS_KEY` (`config/model-tiers.json`) if any mark changed, writes `tiers.save` audit entry | **Delete** entire block. Also drop `models: Object.keys(models)` from `role.save` audit detail (`line 721`) or keep only `default: entry.model`. |

---

## 6. Test Plan

### 6.1 Current Status vs Post-Change Behavior

| Suite | Command (`package.json` / `README.md`) | Status **today** | Exact changes required |
|---|---|---|---|
| **Worker unit tests** | `npm test` (`vitest run tests/worker`) | **11 files / 105 tests pass** (verified in this sandbox) | **`tests/worker/admin-model.test.ts:72-79` will fail** once `UserOverride.models` is removed. Update `overrides` tests to verify `default_model` applies directly without requiring membership in `models`, and add a test confirming legacy `{ models: ["x"], default_model: "b" }` JSON from R2 still applies `default_model` and ignores `models`. In **`tests/worker/templates.test.ts`**, verify all 105+ tests pass and add a test that legacy `name` on `ProviderModelInfo` does not fail `validateProviders()`. |
| **Typecheck** | `npx tsc --noEmit` | **Passes cleanly** (verified in this sandbox) | Must stay zero-error after removing `ModelTier`, `ModelTiers`, `TIER_MARKS`, `loadTiers`, `TIERS_KEY`, `UserOverride.models`, and the 3rd param of `configFingerprint`. |
| **Template CLI check** | Covered by `tests/worker/template-check.test.ts` (part of `npm test`) | **Passes** | Still passes; optionally add a test verifying `scripts/templates.mjs tiers ...` exits non-zero with updated usage text. |
| **Container unit + integration** | `tests/container/run.sh` | **Passes today** (tests obsolete `U+2800` `model_aliases`) | Remove `U+2800` model entries + `model_aliases` from `PROVIDER` (`lines 47-51`) and delete `== tier marks in model names` (`lines 109-121`). `tests/container/test_af_state.py` and `tests/container/chat_sim.py` need **no changes**. |
| **Worker + container e2e** | `node tests/e2e/run.mjs` | **Already fails today at lines 410 & 412** (stale since `1aba738` stopped writing `custom_providers`/`model_aliases` into `config.yaml`) | Delete `tiers.json` / `r2Put("config/model-tiers.json", ...)` (`lines 168-169`). Update `POST /roles/engineers` (`line 316`) and `POST /roles/bad` (`line 319`) to remove `models` field (or pass plain `model: "big"`). Update hostile override XSS test (`line 322`) to submit `default_model: hostile` instead of `models: hostile`. Remove `models: ""` from lines `391` and `421`. Delete assertions at `lines 410-412` (`$$$\u2800big\u2800(2k)`, role form mark display, `alice-gw` / `big` in `config.yaml`) and rely on existing `roleInfo.model === "m"` (`line 417`), `keyInEnv === "1"` (`line 415`), and `pending clears` (`line 419`). |

### 6.2 What Can Run Where

- **In this sandbox (Node 22 + Vitest + TypeScript; no Docker, no Python `ruamel.yaml`):**
  - `npm test` (`vitest run tests/worker`, including `template-check.test.ts`)
  - `npx tsc --noEmit`
  - `node scripts/templates.mjs check ...`
- **Requires a host with Docker (and container build):**
  - `tests/container/run.sh` (unit tests with `/usr/local/bin/af-python` + full container integration)
  - `node tests/e2e/run.mjs` (`wrangler dev` + local workerd containers)
- **Requires dev deployment (`agents-dev.hermes-test.app` via `.github/workflows/deploy-dev.yml`):**
  - Live visual inspection of `/__af/admin`, `/__af/admin/u/:sub`, `/__af/admin/roles`, `/__af/admin/roles/:name` (confirming no picker lists or mark help text, role creation/save works without `tiers.save` audit entries, override `default_model` works, and one-time `"Change waiting for next boot"` clears cleanly on next boot).

---

## 7. Verification Checklist Before Merge

- [ ] `npx tsc --noEmit` exits 0.
- [ ] `npm test` passes (all worker test files, including updated `admin-model.test.ts`, `templates.test.ts`, `template-check.test.ts`).
- [ ] `node scripts/templates.mjs` with no args prints usage without `tiers`; `node scripts/templates.mjs tiers ...` fails with usage error.
- [ ] `tests/container/run.sh` passes on a Docker-capable host (no `== tier marks in model names` section; first-launch inference still passes).
- [ ] `node tests/e2e/run.mjs` passes on a Docker-capable host (or, if run post-deploy, manual smoke test on `agents-dev.hermes-test.app` covers all admin screens + Apply now).
- [ ] Straggler grep across repo (excluding `.git`, `node_modules`, `plans/`, and historical `PLAN.md`):
  ```bash
  grep -rnE --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=plans \
    'model-tiers|TIER_MARKS|loadTiers|TIERS_KEY|ModelTier|modelLabel|contextText|splitMark|MARK_INPUT|tiers\.save|model_aliases|2800|⠀|\.\.\$|\.\$\$|\*\$\$\$' \
    src/ scripts/ templates/ tests/ docs/ README.md ONBOARDING.md .gitignore
  ```
  Must return **zero matches** (and a separate check for `picker` and `tiers` should match only unrelated items: `src/themes.ts:108` theme picker, `src/prune.ts:92` backup retention tiers, `tests/container/test_sandbox_fs.py:276` folder picker, and intentional `config.yaml` pointer copy in `src/admin.ts` / `README.md`).
- [ ] Deploy to dev (`agents-dev.hermes-test.app`) and verify `/__af/admin`, `/__af/admin/u/:sub`, `/__af/admin/roles`, and `/__af/admin/roles/:name` render cleanly with strict CSP and no broken forms.

---

## 8. Risks & Rollbacks

| Risk | Impact | Mitigation / Rollback |
|---|---|---|
| **One-time fingerprint change** (removing `tiers` from `configFingerprint`) | Every existing user in `/__af/admin` displays `"Change waiting for next boot"` until their next boot. No containers are restarted automatically; no user sessions are disrupted. | Expected and self-clearing on next boot. Note in PR description. |
| **Orphaned R2 `config/model-tiers.json`** | Sits unused in R2 (~500 B). | Leave in place during rollout; rollback to the previous Worker version immediately resumes reading it without data loss. Delete manually later once baked in. |
| **Legacy fields in existing R2 JSON objects** (`models` in `config/overrides/<email>.json`; `name` in `templates/<role>/template.json`) | Could break parsing if strict validation rejected unknown keys. | Neither `loadOverride()` nor `validateProviders()` rejects extra keys after removing the `info?.name` check; legacy keys are harmlessly ignored on read and dropped on next save. |
| **Users whose stored `config/users/<sub>/config.yaml` already contains `model_aliases` / `U+2800` names** | Accounts created before raw-config migration may still have old `model_aliases` and marked keys in their personal `config.yaml` in R2. | **Explicitly out of scope** to mutate or strip existing users' `config.yaml` documents automatically — under the raw-config contract (`src/userconfig.ts`), the account's `config.yaml` is user-owned and never rewritten except for platform keys (`webapp`, `dashboard.trusted_proxies`, `dev_sandbox`). Admins or users who want to remove old aliases can edit or upload a clean `config.yaml` via `/__af/admin/u/:sub/config`. |
| **Rollback** | Standard Cloudflare Worker rollback (`wrangler rollback`) or reverting the PR restores the prior Worker immediately (no destructive R2 or KV migrations occur). | Safe as long as `config/model-tiers.json` is not deleted before verification completes. |

---

## 9. Explicitly Out of Scope

- **Auto-migrating or stripping `model_aliases` / marked model keys** from existing per-user, per-role, or base `config.yaml` documents in R2.
- **Deleting `config/model-tiers.json`** from R2 automatically (operator decision per environment).
- **Redesigning or removing `template.json` / `GatewayProviderEntry`** fields that are unrelated to model-picker insertions (`base_url`, `gateway_id`, `extra_headers`, `api_mode`, `discover_models`, `key_env`, `credential`, `provider_candidates` first-boot selection).
- **Changing `container/af_state.py`** (already clean of picker/tier insertion; dark-mode seeding in `_seed_ui_preferences` and first-boot provider selection in `_select_provider` stay).
- **Editing historical plan files** under `plans/` (or rewriting historical dated logs in `PLAN.md`).
- **Capturing a replacement screenshot** for `docs/images/models.png` (follow-up visual doc polish after dev deploy).
