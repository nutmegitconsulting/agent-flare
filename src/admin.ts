import { AsyncLocalStorage } from "node:async_hooks";
import { chooseTheme, contrastWarnings, customCookie, CUSTOM_FIELDS, DEFAULT_THEME, THEME_NAMES, themeCookie, themeFromCookies, THEMES, validateCustom, type Theme, type ThemeName } from "./themes";
/**
 * The admin screens. Server-rendered, with no script. They are mounted behind the same checks as every admin
 * route: the Worker's Access JWT verification and ADMIN_EMAILS. Mutating routes enforce in-Worker
 * same-origin CSRF checks, with a Cloudflare WAF rule as defense-in-depth. ADMIN_EMAILS
 * is a Worker var, and nothing here can change it, so an admin can't lose access through these screens.
 *
 * A role is a template; assigning one is an entry in assignments.users. Roles supply provider credentials,
 * .env values, a first-boot default model, and an optional seed config.yaml; picker models live in config.yaml.
 * They make things easy, and they aren't access limits.
 *
 * Keys are write-only. Nothing here reads a value: screens show only where a key comes from and when it changed.
 */
import type { Context, Hono } from "hono";
import type { AccessIdentity } from "./access";
import {
  bootKeyStatuses, clearEnvValue, clearProviderKey, envStatuses, keyStatuses, setEnvValue, setProviderKey,
  validateEnvName, type EnvScope, type KeyScope, type KeyStatus,
} from "./credentials";
import { loadAntigravityAccess, saveAntigravityAccess, type AntigravityAccessConfig } from "./antigravity-access";
import { configFingerprint, loadOverride, overrideKey, resolveEffective, type Effective, type UserOverride } from "./effective";
import type { Env } from "./env";
import { escapeHtml as e } from "./pages";
import { backupKey, getIndex, type BackupEntry } from "./persistence";
import { awakeCount, loadSettings, saveSettings } from "./settings";
import { parseLeaseHours } from "./lease";
import { validateProviders, type GatewayProviderEntry } from "./providers";
import type { AgentSandbox } from "./sandbox";
import { checkConfigText, loadBaseConfig, loadRoleConfig, loadUserConfig, saveBaseConfig, saveRoleConfig } from "./userconfig";
import { loadAssignments, pickTemplate, templateSecrets, type Assignments, type TemplateDefinition } from "./templates";
import { syncTeamsToAiProxy } from "./ai-sync";

type Vars = { identity: AccessIdentity; jwt: string };
type App = Hono<{ Bindings: Env; Variables: Vars }>;
type Ctx = Context<{ Bindings: Env; Variables: Vars }>;
type SandboxFor = (env: Env, sub: string) => AgentSandbox;

const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EMAIL_RE = /^[^\s@<>"']{1,128}@[^\s@<>"']{1,128}$/;
const GATEWAY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MODEL_RE = /^[A-Za-z0-9@][A-Za-z0-9@._:/+-]{0,127}$/;
const AUDIT_PREFIX = "audit/";
const MAX_KEY_LENGTH = 4096;

// ---------------------------------------------------------------------------
// Audit: one new object per change, never rewritten. Holds names and fields, never a value of a key.
// ---------------------------------------------------------------------------

interface AuditRecord {
  at: string;
  actor: string;
  action: string;
  target: string;
  detail?: Record<string, unknown>;
}

export async function audit(c: Ctx, action: string, target: string, detail?: Record<string, unknown>): Promise<void> {
  const at = new Date();
  // Inverted time, so listing returns the newest first.
  const order = String(9_999_999_999_999 - at.getTime()).padStart(13, "0");
  const record: AuditRecord = { at: at.toISOString(), actor: c.get("identity").email, action, target, ...(detail ? { detail } : {}) };
  await c.env.BACKUP_BUCKET.put(`${AUDIT_PREFIX}${order}-${crypto.randomUUID()}.json`, JSON.stringify(record));
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

export const pageContext = new AsyncLocalStorage<{ name: ThemeName | "custom"; tokens: Theme; path: string; savedCustom: Theme | null }>();

function themeForm(current: ThemeName | "custom", path: string): string {
  const label = (name: string) => name[0].toUpperCase() + name.slice(1);
  const button = (name: string) => name === current
    ? `<button name="theme" value="${name}" class="current" aria-current="true">${label(name)} (current)</button>`
    : `<button name="theme" value="${name}">${label(name)}</button>`;
  // Fixed colours, whatever a custom theme has made of the rest of the page.
  const reset = current === "custom"
    ? `<button name="reset" value="1" style="background:#000;color:#fff;border:2px solid #fff;margin:0">Reset to Ember</button>` : "";
  return `<form method="post" action="/__af/admin/theme" class="themes"><input type="hidden" name="back" value="${e(path)}"><span class="muted">Theme</span>
    ${[...THEME_NAMES.map(button), button("custom")].join(" ")} <a href="/__af/admin/theme">Edit colours</a> ${reset}</form>`;
}

export function page(title: string, body: string, status = 200): Response {
  const context = pageContext.getStore() ?? { name: DEFAULT_THEME, tokens: THEMES[DEFAULT_THEME], path: "/__af/admin", savedCustom: null };
  const t = context.tokens;
  return new Response(`<!doctype html>
<html lang="en" style="background:${t.bg}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${e(title)} · Agent Flare</title>
<style>
  :root { color-scheme:dark; --bg:${t.bg}; --surface:${t.surface}; --surface-2:${t.surface2}; --fg:${t.fg}; --muted:${t.muted}; --line:${t.line}; --field-line:${t.fieldLine}; --warn:${t.warn}; --link:${t.link}; --accent:${t.accent}; --on-accent:${t.onAccent}; --accent-hover:${t.accentHover}; }
  html { background:var(--bg); }
  body { margin:0 auto; max-width:60rem; padding:16px; background:var(--bg); color:var(--fg); font:15px/1.5 system-ui,sans-serif; }
  a { color:var(--link); } nav { background:var(--surface-2); margin:-16px -16px 0; padding:.5rem 16px; display:flex; flex-wrap:wrap; align-items:center; gap:.25rem 1rem; } nav a { display:inline-block; padding:.45rem 0; }
  h1 { font-size:1.3rem; } h2 { font-size:1.05rem; margin-top:1.75rem; }
  .scroll { overflow-x:auto; } table { border-collapse:collapse; width:100%; }
  th,td { text-align:left; padding:.35rem .6rem; border-bottom:1px solid var(--line); vertical-align:top; overflow-wrap:anywhere; } th { background:var(--surface); }
  label { display:block; margin:.6rem 0 .15rem; }
  input,select,textarea { font:inherit; max-width:100%; box-sizing:border-box; background:var(--surface); color:var(--fg); border:1px solid var(--field-line); border-radius:4px; padding:.35rem .5rem; }
  input[type=text],input[type=password],textarea { width:32rem; } .muted { color:var(--muted); } .warn { color:var(--warn); }
  input[type=checkbox] { width:1.1rem; height:1.1rem; margin:0; vertical-align:middle; accent-color:var(--accent); cursor:pointer; }
  label.check { display:inline-flex; align-items:center; gap:.5rem; margin:.35rem 0; cursor:pointer; }
  code { overflow-wrap:anywhere; } form.inline { display:inline; }
  button { font:inherit; margin-top:.6rem; padding:.4rem .9rem; background:var(--accent); color:var(--on-accent); border:0; border-radius:4px; cursor:pointer; } button:hover { background:var(--accent-hover); }
  .themes { margin-left:auto; display:flex; flex-wrap:wrap; align-items:center; gap:.4rem; } .themes button { margin:0; background:transparent; color:var(--link); border:1px solid var(--field-line); }
  .themes button:hover { background:var(--surface); } .themes button.current { color:var(--fg); font-weight:600; border-color:var(--fg); }
  :focus-visible { outline:2px solid var(--link); outline-offset:2px; }
  @media (pointer:coarse), (max-width:40rem) { input:not([type=checkbox]),select,button,nav a { min-height:44px; } input[type=checkbox] { width:22px; height:22px; } }
</style></head><body>
<nav><a href="/__af/admin">Users</a><a href="/__af/admin/roles">Roles</a><a href="/__af/admin/antigravity">Antigravity</a><a href="/__af/admin/audit">Audit</a><a href="/__af/admin/ai">AI Proxy</a>${themeForm(context.name, context.path)}</nav>
<h1>${e(title)}</h1>${body}</body></html>`, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "same-origin",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

const problem = (message: string, back: string) =>
  page("That didn't save", `<p class="warn">${e(message)}</p><p>Nothing was changed. <a href="${e(back)}">Back</a></p>`, 400);

const seeOther = (location: string) => new Response(null, { status: 303, headers: { location } });

/** The config.yaml editor, shared by a user's page and a role's page. The text is the whole file. */
const configForm = (action: string, text: string | null) => `
  <form method="post" action="${e(action)}">
    <label for="cfg">config.yaml</label>
    <textarea id="cfg" name="config" rows="32" spellcheck="false" style="font-family:monospace">${e(text ?? "")}</textarea>
    <p class="muted">Put a secret in <code>.env</code> and name it with <code>key_env</code>; a literal key is refused. Hermes sets <code>_config_version</code> itself: leave it in place. The webapp and dashboard settings are set by the platform and overwrite this file's values on every start.</p>
    <button>Save</button>
  </form>`;
const when = (iso: string | null | undefined) => (iso ? e(iso.replace("T", " ").slice(0, 16)) + " UTC" : "not recorded");

function keyText(status: KeyStatus | undefined): string {
  if (!status || status.source === "none") return `<span class="warn">Not set</span>`;
  if (status.source === "worker-secret") return "Set, from the Worker secret";
  return `Set, for this ${status.source}. Changed ${when(status.changedAt)}`;
}

/** Variables set by name in one scope, each with a remove button, and a form to set one. Never a value. */
function envSection(action: string, set: Record<string, string | null>, inherited: Record<string, string | null> = {}): string {
  const rows = Object.entries(set).map(([name, changedAt]) => `<tr><td><code>${e(name)}</code></td><td>Set. Changed ${when(changedAt)}</td>
    <td><form method="post" action="${action}" class="inline"><input type="hidden" name="name" value="${e(name)}">
      <button name="action" value="clear">Remove</button></form></td></tr>`).join("");
  const fromBase = Object.keys(inherited).filter((name) => !(name in set));
  return `
    <div class="scroll"><table><tr><th>Variable</th><th>Status</th><th></th></tr>
      ${rows || `<tr><td colspan="3" class="muted">None set here.</td></tr>`}</table></div>
    ${fromBase.length ? `<p class="muted">Set for everyone, and used here unless replaced: ${fromBase.map((n) => `<code>${e(n)}</code>`).join(", ")}.</p>` : ""}
    <form method="post" action="${action}">
      <label for="env-name">Variable name in .env</label><input id="env-name" type="text" name="name" autocomplete="off" placeholder="TEAM_GATEWAY_API_KEY">
      <label for="env-value">Value</label><input id="env-value" type="password" name="value" autocomplete="off">
      <button name="action" value="set">Save variable</button></form>
    <p class="muted">A value is written to <code>.env</code> at the next boot and can't be read back here. Saving a name that is already set replaces it.</p>`;
}

function roleOptions(roles: string[], selected: string | null | undefined, none: string): string {
  return `<option value="">${e(none)}</option>` +
    roles.map((r) => `<option value="${e(r)}"${r === selected ? " selected" : ""}>${e(r)}</option>`).join("");
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function listRoles(bucket: R2Bucket): Promise<string[]> {
  const listing = await bucket.list({ prefix: "templates/", delimiter: "/" });
  return listing.delimitedPrefixes.map((p) => p.split("/")[1]).sort();
}

async function readDefinition(bucket: R2Bucket, role: string): Promise<TemplateDefinition | null> {
  const object = await bucket.get(`templates/${role}/template.json`);
  return object ? ((await object.json()) as TemplateDefinition) : null;
}

function antigravityLabel(access: AntigravityAccessConfig, email: string | null, role: string | null): string {
  const direct = Boolean(email && access.users.includes(email.toLowerCase()));
  const viaRole = Boolean(role && access.roles.includes(role));
  if (direct && viaRole) return "Allowed (user + team)";
  if (direct) return "Allowed (user)";
  if (viaRole) return `Allowed (via team ${role})`;
  return "Disabled";
}

function antigravityShortLabel(access: AntigravityAccessConfig, email: string | null, role: string | null): string {
  const direct = Boolean(email && access.users.includes(email.toLowerCase()));
  const viaRole = Boolean(role && access.roles.includes(role));
  if (direct) return "Enabled (user)";
  if (viaRole) return "Enabled (role)";
  return "Disabled";
}

async function listOverrideEmails(bucket: R2Bucket): Promise<string[]> {
  try {
    const listing = await bucket.list({ prefix: "config/overrides/" });
    const out: string[] = [];
    for (const obj of listing.objects ?? []) {
      const m = obj.key.match(/^config\/overrides\/(.+)\.json$/);
      if (m && EMAIL_RE.test(m[1].toLowerCase())) out.push(m[1].toLowerCase());
    }
    return out;
  } catch {
    return [];
  }
}

interface UserView {
  sub: string;
  email: string | null;
  details: Awaited<ReturnType<AgentSandbox["describe"]>>;
  backups: number;
  effective: Effective | null;
  keys: Record<string, KeyStatus>;
  pending: boolean;
}

async function readUser(c: Ctx, sandboxFor: SandboxFor, sub: string): Promise<UserView> {
  const details = await sandboxFor(c.env, sub).describe();
  const backups = (await getIndex(c.env.BACKUP_BUCKET, sub).catch(() => [])).length;
  const email = details.identity;
  if (!email) return { sub, email, details, backups, effective: null, keys: {}, pending: false };
  const effective = await resolveEffective(c.env.BACKUP_BUCKET, email, details.groups ?? [], templateSecrets(c.env));
  const keys = await keyStatuses(c.env, email, effective.role, effective.providers);
  const applied = (details.config as { fingerprint?: string } | null)?.fingerprint;
  const bootKeys = await bootKeyStatuses(c.env, email, effective.role, effective.providers);
  return { sub, email, details, backups, effective, keys, pending: !!applied && applied !== await configFingerprint(effective, bootKeys) };
}

const minutesFrom = (at: number | null | undefined) => (at ? `${Math.max(0, Math.ceil((at - Date.now()) / 60_000))} min` : "unknown");
const when2 = (ms: number | null | undefined) => (ms ? when(new Date(ms).toISOString()) : "unknown");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function backupRows(base: string, backups: BackupEntry[], lastRestore: { id?: string; at?: number; skipped?: string[] } | null): string {
  const newest = backups.at(-1)?.id;
  return [...backups].reverse().map((b) => {
    const size = b.stagedBytes;
    const status = lastRestore?.id === b.id ? `Restored and verified ${when2(lastRestore.at)}`
      : lastRestore?.skipped?.includes(b.id) ? "Failed verification" : "Not restored yet";
    return `<tr><td>${when(b.createdAt)}${b.id === newest ? " <strong>(newest)</strong>" : ""}</td>
      <td>${size ? `${(size / 1_048_576).toFixed(1)} MB` : "unknown"}</td>
      <td>${e(status)}</td>
      <td><a href="${base}/backups/${encodeURIComponent(b.id)}">Download</a></td></tr>`;
  }).join("");
}

const PENDING = `<span class="warn">Change waiting for next boot</span>`;

function statusText(user: UserView): string {
  const state = user.details.status;
  if (user.details.parked) return "Stopped, until the user wakes it";
  if (state.state === "failed") return `<span class="warn">Failed</span>`;
  return state.state === "ready" ? "Ready" : `Asleep or starting`;
}

const SOURCE_TEXT: Record<Effective["source"], string> = {
  override: "per-user override",
  role: "assigned role",
  assignment: "group, domain or default assignment",
  none: "nothing assigned",
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function adminScreens(admin: App, sandboxFor: SandboxFor, activeUsers: (bucket: R2Bucket) => Promise<string[]>): void {
  // The theme comes from cookies, checked here on every request, and reaches page() without passing through each route.
  admin.use("*", (c, next) => {
    const url = new URL(c.req.url);
    const theme = themeFromCookies(c.req.header("cookie"));
    return pageContext.run({ ...theme, path: url.pathname + url.search }, () => next());
  });

  admin.post("/theme", async (c) => {
    const { cookies, location } = chooseTheme(await c.req.parseBody(), c.req.header("cookie"));
    const headers = new Headers({ location });
    for (const cookie of cookies) headers.append("set-cookie", cookie);
    return new Response(null, { status: 303, headers });
  });

  admin.get("/theme", (c) => {
    const { tokens, name } = pageContext.getStore()!;
    const warnings = name === "custom" ? contrastWarnings(tokens) : [];
    return page("Theme colours", `
      ${warnings.length ? `<p class="warn" style="background:#000;color:#fff;padding:.5rem;border:2px solid #fff">Some text may be hard to read: ${warnings.map(e).join("; ")}. It's saved anyway.</p>` : ""}
      <p class="muted">Each one as #rrggbb. Saved in this browser only.</p>
      <form method="post" action="/__af/admin/theme/custom">
        ${CUSTOM_FIELDS.map(([key, label]) => `<label for="c-${key}">${e(label)}</label><input id="c-${key}" type="text" name="${key}" value="${e(tokens[key])}" pattern="#[0-9a-fA-F]{6}" maxlength="7" required>`).join("")}
        <br><button>Save</button>
      </form>`);
  });

  admin.post("/theme/custom", async (c) => {
    const result = validateCustom(await c.req.parseBody());
    if ("invalid" in result) return problem(`Each colour has to be #rrggbb. Check: ${result.invalid.join(", ")}.`, "/__af/admin/theme");
    const headers = new Headers({ location: "/__af/admin/theme" });
    headers.append("set-cookie", customCookie(result.theme));
    headers.append("set-cookie", themeCookie("custom"));
    return new Response(null, { status: 303, headers });
  });

  admin.get("/", async (c) => {
    const listing = await c.env.BACKUP_BUCKET.list({ prefix: "users/", delimiter: "/" });
    const subs = [...new Set([...listing.delimitedPrefixes.map((p) => p.split("/")[1]), ...(await activeUsers(c.env.BACKUP_BUCKET))])];
    const [users, agyAccess] = await Promise.all([
      Promise.all(subs.map((sub) => readUser(c, sandboxFor, sub))),
      loadAntigravityAccess(c.env.BACKUP_BUCKET),
    ]);
    const rows = users.map((u) => `<tr>
      <td><a href="/__af/admin/u/${encodeURIComponent(u.sub)}">${e(u.email ?? u.sub)}</a></td>
      <td>${statusText(u)}</td><td>${u.backups}</td><td>${e(u.effective?.role ?? "none")}</td>
      <td>${e(antigravityShortLabel(agyAccess, u.email, u.effective?.role ?? null))}</td>
      <td>${e((u.details.config as { inference?: { selected?: string | null } } | null)?.inference?.selected ?? "none")}</td>
      <td>${u.pending ? PENDING : "Up to date"}</td></tr>`).join("");
    return page("Users", `<div class="scroll"><table><tr><th>User</th><th>Status</th><th>Backups</th><th>Role</th><th>Antigravity</th><th>Provider</th><th>Config</th></tr>
      ${rows || `<tr><td colspan="7" class="muted">Nobody has logged in yet.</td></tr>`}</table></div>
      <h2>Containers awake at once</h2>
      <p>${await awakeCount(c.env.BACKUP_BUCKET)} awake now. Containers already running are never stopped by this. Someone over the limit sees an "at capacity" page.</p>
      <form method="post" action="/__af/admin/settings"><label for="max-awake">Limit, 0 for no limit</label>
        <input id="max-awake" type="text" inputmode="numeric" name="maxAwake" value="${(await loadSettings(c.env.BACKUP_BUCKET)).maxAwake}"> <button>Save</button></form>
      <p class="muted">Admins come from the ADMIN_EMAILS Worker variable. These screens can't change it.</p>`);
  });

  admin.get("/u/:sub", async (c) => {
    const sub = c.req.param("sub");
    const user = await readUser(c, sandboxFor, sub);
    if (!user.email || !user.effective) return page("Unknown user", `<p>No one with this ID has logged in.</p>`, 404);
    const { effective: eff } = user;
    const base = `/__af/admin/u/${encodeURIComponent(sub)}`;
    const roles = await listRoles(c.env.BACKUP_BUCKET);
    const override: UserOverride = eff.override ?? {};
    const assignments = await loadAssignments(c.env.BACKUP_BUCKET);
    const agyAccess = await loadAntigravityAccess(c.env.BACKUP_BUCKET);
    const agyDirect = agyAccess.users.includes(user.email.toLowerCase());
    const agyEffective = antigravityLabel(agyAccess, user.email, eff.role);
    const assigned = Object.entries(assignments?.users ?? {}).find(([k]) => k.toLowerCase() === user.email!.toLowerCase())?.[1];
    const providers = eff.providers.map((p) => `<h3><code>${e(p.name)}</code></h3>
      <p>Gateway: <code>${e(p.gateway_id ?? "none")}</code>. Key: ${keyText(user.keys[p.name])}</p>
      <p>First-boot default model: <code>${e(p.model ?? Object.keys(p.models)[0] ?? "none")}</code>. Models shown in the picker are configured in <a href="${base}/config">config.yaml</a>.</p>
      <form method="post" action="${base}/key"><input type="hidden" name="provider" value="${e(p.name)}">
        <label for="key-${e(p.name)}">New key for this user only</label>
        <input id="key-${e(p.name)}" type="password" name="value" autocomplete="off">
        <button name="action" value="set">Save key</button>
        <button name="action" value="clear">Remove this user's key</button></form>`).join("");
    const templateKeys = eff.template;
    return page(user.email, `
      <p>${statusText(user)}. ${user.backups} backup(s). ${user.pending ? PENDING : "Running config is up to date."}</p>
      ${user.details.status.state === "failed" ? `<p class="warn">${e(user.details.status.error)}</p>` : ""}
      <p><a href="${base}/config">Edit config.yaml</a></p>
      <h2>Container</h2>
      ${(() => {
        const lease = user.details.lease as { state: string; reason?: string; stopsAt?: number; idleAt?: number };
        return lease.state === "awake"
          ? `<p>Awake. ${lease.reason === "lease" ? `Kept awake until ${when2(lease.stopsAt)}.` : lease.idleAt ? `Idle time runs out in ${minutesFrom(lease.idleAt)}.` : "The user's status chip hasn't reported yet."}</p>
             <form method="post" action="${base}/keep-awake" class="inline"><button name="hours" value="1">Keep awake 1 hour</button> <button name="hours" value="2">Keep awake 2 hours</button></form>
             <form method="post" action="${base}/stop" class="inline"><button>Stop, saving first</button></form>`
          : `<p>${lease.state === "parked" ? "Stopped, until the user wakes it." : "Asleep. It starts when the user opens the page."}</p>`;
      })()}
      <h2>Backups</h2>
      <p class="warn">A download holds this person's chats and files, and any passwords or keys in them.</p>
      <div class="scroll"><table><tr><th>When</th><th>Size</th><th>Status</th><th></th></tr>
      ${backupRows(base, await getIndex(c.env.BACKUP_BUCKET, sub).catch(() => []), user.details.lastRestore as never) || `<tr><td colspan="4" class="muted">No backups yet.</td></tr>`}</table></div>

      <h2>Effective config</h2>
      <p>Role: <strong>${e(eff.role ?? "none")}</strong>, from ${e(SOURCE_TEXT[eff.source])}. Order: per-user override, then assigned role, then group, domain and default assignments.</p>
      ${providers || `<p class="muted">No providers. This user opens Hermes's own setup.</p>`}
      <p>This account's config.yaml is <a href="${base}/config">edited here</a>. Saving restarts a running container, so an open session is disconnected.<br>
         Set once, then the user's to change: ${e(Object.keys(templateKeys?.configDefaults ?? {}).join(", ") || "none")}.<br>
         Environment variables from the role: ${e(Object.keys(templateKeys?.env ?? {}).join(", ") || "none")}.</p>

      <h2>Environment variables for this user</h2>
      <p class="muted">For keys that don't come from a role, such as one a base config.yaml names with <code>key_env</code>. These replace a value of the same name set for everyone or by the role.</p>
      ${envSection(`${base}/env`, await envStatuses(c.env, { kind: "user", email: user.email }), await envStatuses(c.env, { kind: "base" }))}

      <h2>Role</h2>
      <form method="post" action="${base}/role"><label for="role">Assigned role</label>
        <select id="role" name="role">${roleOptions(roles, assigned, "No direct assignment")}</select>
        <button>Save role</button></form>

      <h2>Google Antigravity</h2>
      <p>Effective access: <strong>${e(agyEffective)}</strong>. Manage all teams and users in <a href="/__af/admin/antigravity">Antigravity access</a>.</p>
      <form method="post" action="${base}/antigravity">
        <label class="check"><input type="checkbox" name="enabled" value="1"${agyDirect ? " checked" : ""}> Enable Google Antigravity for this user</label>
        <br><button>Save</button></form>

      <h2>Overrides for this user</h2>
      <p class="muted">These replace what the role says for this user. Leave blank to use the role.</p>
      <form method="post" action="${base}/override">
        <label for="o-role">Role, ahead of any assignment</label>
        <select id="o-role" name="role">${roleOptions(roles, override.role, "None")}</select>
        <label for="o-gw">Gateway name</label><input id="o-gw" type="text" name="gateway_id" value="${e(override.gateway_id ?? "")}">
        <label for="o-default">Default model</label><input id="o-default" type="text" name="default_model" value="${e(override.default_model ?? "")}">
        <p class="muted">Used only if the user hasn't picked one; to change models in the picker, edit <a href="${base}/config">config.yaml</a>.</p>
        <br><button>Save overrides</button></form>

      <h2>When changes take effect</h2>
      <p>Every change on this page applies at this user's next boot: when their container wakes after sleeping, or when you apply it below. A running container doesn't change until then.</p>
      <p>A default model applies only if the user hasn't picked their own. Their conversations, files and their own settings stay as they are. A default model makes first launch easy, and isn't an access limit.</p>
      <form method="post" action="${base}/apply"><button>Apply now: save a snapshot, then restart on next visit</button></form>
      <p class="muted">If the snapshot fails, the container stays up and nothing changes. This ends any turn in progress.</p>`);
  });

  admin.post("/u/:sub/keep-awake", async (c) => {
    const sub = c.req.param("sub");
    const back = `/__af/admin/u/${encodeURIComponent(sub)}`;
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return problem("No one with this ID has logged in.", "/__af/admin");
    const hours = parseLeaseHours(Number(String((await c.req.parseBody()).hours ?? "")));
    if (!hours) return problem("Keep awake is 1 or 2 hours.", back);
    const result = await sandboxFor(c.env, sub).keepAwake(hours);
    if ("error" in result) return problem("The container isn't running.", back);
    await audit(c, "keep-awake", email, { hours });
    return seeOther(back);
  });

  admin.post("/u/:sub/stop", async (c) => {
    const sub = c.req.param("sub");
    const back = `/__af/admin/u/${encodeURIComponent(sub)}`;
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return problem("No one with this ID has logged in.", "/__af/admin");
    const result = await sandboxFor(c.env, sub).stopByUser();
    if ("error" in result) {
      await audit(c, "stop.failed", email);
      return problem("The snapshot failed, so the container stays up and nothing changed.", back);
    }
    await audit(c, "stop", email, { result: result.status });
    return seeOther(back);
  });

  // Only an ID in this user's own index resolves, and it only ever names that backup's archive, so this can't
  // reach any other object in the bucket. Streams from R2: nothing is held in memory.
  admin.get("/u/:sub/backups/:id", async (c) => {
    const sub = c.req.param("sub");
    const id = c.req.param("id");
    if (!UUID_RE.test(id)) return c.text("Not found", 404);
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    const entry = (await getIndex(c.env.BACKUP_BUCKET, sub).catch(() => [])).find((b) => b.id === id);
    if (!email || !entry) return c.text("Not found", 404);
    const key = backupKey(entry.id);
    const object = await c.env.BACKUP_BUCKET.get(key);
    if (!object) return c.text("Not found", 404);
    await audit(c, "backup.download", email, { backup: id });
    return new Response(object.body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(object.size),
        "content-disposition": `attachment; filename="agent-flare-${id}.sqsh"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });

  admin.post("/settings", async (c) => {
    const value = Number(String((await c.req.parseBody()).maxAwake ?? ""));
    if (!Number.isInteger(value) || value < 0 || value > 10_000) return problem("That has to be a whole number, 0 for no limit.", "/__af/admin");
    await saveSettings(c.env.BACKUP_BUCKET, { maxAwake: value });
    await audit(c, "settings.max-awake", "all", { maxAwake: value });
    return seeOther("/__af/admin");
  });

  admin.post("/u/:sub/role", async (c) => {
    const sub = c.req.param("sub");
    const back = `/__af/admin/u/${encodeURIComponent(sub)}`;
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return problem("No one with this ID has logged in.", "/__af/admin");
    const role = String((await c.req.parseBody()).role ?? "");
    const error = await assign(c, email, role);
    return error ? problem(error, back) : seeOther(back);
  });

  admin.post("/u/:sub/antigravity", async (c) => {
    const sub = c.req.param("sub");
    const back = `/__af/admin/u/${encodeURIComponent(sub)}`;
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return problem("No one with this ID has logged in.", "/__af/admin");
    const enabled = String((await c.req.parseBody()).enabled ?? "") === "1";
    const lower = email.toLowerCase();
    const current = await loadAntigravityAccess(c.env.BACKUP_BUCKET);
    const nextUsers = current.users.filter((u) => u !== lower);
    if (enabled) nextUsers.push(lower);
    await saveAntigravityAccess(c.env.BACKUP_BUCKET, { roles: current.roles, users: nextUsers });
    await audit(c, "antigravity.access.user", lower, { enabled });
    return seeOther(back);
  });

  admin.post("/u/:sub/override", async (c) => {
    const sub = c.req.param("sub");
    const back = `/__af/admin/u/${encodeURIComponent(sub)}`;
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return problem("No one with this ID has logged in.", "/__af/admin");
    const body = await c.req.parseBody();
    const role = String(body.role ?? "").trim();
    const gateway_id = String(body.gateway_id ?? "").trim();
    const default_model = String(body.default_model ?? "").trim();
    if (role && !(await readDefinition(c.env.BACKUP_BUCKET, role))) return problem("That role doesn't exist.", back);
    if (gateway_id && !GATEWAY_RE.test(gateway_id)) return problem("Gateway names are letters, digits, dashes and underscores.", back);
    if (default_model && !MODEL_RE.test(default_model)) return problem(`That isn't a model ID: ${default_model}`, back);
    const override: UserOverride = {
      ...(role ? { role } : {}), ...(gateway_id ? { gateway_id } : {}),
      ...(default_model ? { default_model } : {}),
    };
    if (Object.keys(override).length) await c.env.BACKUP_BUCKET.put(overrideKey(email), JSON.stringify(override));
    else await c.env.BACKUP_BUCKET.delete(overrideKey(email));
    await audit(c, "override.set", email, { ...override });
    await maybeAutoSyncAiProxy(c);
    return seeOther(back);
  });

  admin.post("/u/:sub/key", async (c) => {
    const sub = c.req.param("sub");
    const back = `/__af/admin/u/${encodeURIComponent(sub)}`;
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return problem("No one with this ID has logged in.", "/__af/admin");
    return saveKey(c, { kind: "user", email }, email, back);
  });

  admin.post("/u/:sub/env", async (c) => {
    const sub = c.req.param("sub");
    const back = `/__af/admin/u/${encodeURIComponent(sub)}`;
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return problem("No one with this ID has logged in.", "/__af/admin");
    return saveEnv(c, { kind: "user", email }, email, back);
  });

  admin.get("/u/:sub/config", async (c) => {
    const sub = c.req.param("sub");
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return page("Unknown user", `<p>No one with this ID has logged in.</p>`, 404);
    const text = await loadUserConfig(c.env.BACKUP_BUCKET, sub);
    const base = `/__af/admin/u/${encodeURIComponent(sub)}`;
    return page(`config.yaml: ${email}`, `
      <p><a href="${base}">Back to ${e(email)}</a></p>
      ${text === null ? `<p class="muted">No config.yaml yet. It's created from the role's on this account's first start.</p>`
        : `<p><a href="${base}/config.yaml">Download config.yaml</a></p>`}
      <form method="post" action="${base}/config" enctype="multipart/form-data">
        <label for="cfg-file">Upload a config.yaml</label>
        <input type="file" id="cfg-file" name="file" accept=".yaml,.yml,text/yaml,text/plain" required>
        <button>Upload and save</button>
        <p class="muted">Replaces the whole file, with the same checks as Save below.</p>
      </form>
      ${configForm(`${base}/config`, text)}`);
  });

  admin.get("/u/:sub/config.yaml", async (c) => {
    const sub = c.req.param("sub");
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    const text = email ? await loadUserConfig(c.env.BACKUP_BUCKET, sub) : null;
    if (!email || text === null) return c.text("Not found", 404);
    await audit(c, "config.download", email);
    return new Response(text, {
      headers: {
        "content-type": "text/yaml; charset=utf-8",
        "content-disposition": `attachment; filename="config.yaml"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });

  admin.post("/u/:sub/config", async (c) => {
    const sub = c.req.param("sub");
    const back = `/__af/admin/u/${encodeURIComponent(sub)}/config`;
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return problem("No one with this ID has logged in.", "/__af/admin");
    const body = await c.req.parseBody();
    // The upload form sends a file, the editor sends text. Either way it's the whole document.
    const raw = body.file instanceof File ? await body.file.text() : String(body.config ?? "");
    // Editors on Windows can save a byte-order mark and CRLF line ends.
    const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    const check = checkConfigText(text);
    if (!check.ok) return problem(check.error, back);
    const result = await sandboxFor(c.env, sub).applyConfigEdit(check.text);
    if ("error" in result) {
      // The detail can quote files or logs, so it goes to the logs and not the page.
      console.error(`[admin:config:${sub}] ${result.error}`);
      await audit(c, "config.failed", email);
      return problem("The snapshot failed, so the container stays up and nothing changed. Check the logs and try again.", back);
    }
    await audit(c, "config.save", email, { result: result.status, bytes: new TextEncoder().encode(check.text).length });
    return seeOther(`/__af/admin/u/${encodeURIComponent(sub)}`);
  });

  admin.post("/u/:sub/apply", async (c) => {
    const sub = c.req.param("sub");
    const back = `/__af/admin/u/${encodeURIComponent(sub)}`;
    const { identity: email } = await sandboxFor(c.env, sub).describe();
    if (!email) return problem("No one with this ID has logged in.", "/__af/admin");
    const result = await sandboxFor(c.env, sub).applyByRestart();
    if ("error" in result) {
      console.error(`[admin:apply:${sub}] ${result.error}`);
      await audit(c, "apply.failed", email);
      return problem("The snapshot failed, so the container stays up and nothing changed. Check the logs and try again.", back);
    }
    await audit(c, "apply", email, { result: result.status });
    return seeOther(back);
  });

  admin.get("/roles", async (c) => {
    const [roles, agyAccess] = await Promise.all([
      listRoles(c.env.BACKUP_BUCKET),
      loadAntigravityAccess(c.env.BACKUP_BUCKET),
    ]);
    const assignments = (await loadAssignments(c.env.BACKUP_BUCKET)) ?? {};
    const syncedBanner =
      c.req.query("synced") === "1"
        ? `<p style="color:#4ade80">Synced roles and assignments to AI Proxy teams.</p>`
        : "";
    const syncButton = c.env.AI_PROXY
      ? `<form method="post" action="/__af/admin/roles/sync-ai" class="inline"><button>Sync Roles → AI Proxy Teams</button></form>`
      : "";
    const rows = await Promise.all(roles.map(async (r) => {
      const definition = await readDefinition(c.env.BACKUP_BUCKET, r);
      const providers = Array.isArray(definition?.providers) ? (definition.providers as GatewayProviderEntry[]) : [];
      const defaultModel = providers[0]?.model ?? Object.keys(providers[0]?.models ?? {})[0] ?? "none";
      const people = Object.entries(assignments.users ?? {}).filter(([, t]) => t === r).map(([u]) => u);
      const agy = agyAccess.roles.includes(r) ? "Enabled" : "Disabled";
      return `<tr><td><a href="/__af/admin/roles/${encodeURIComponent(r)}">${e(r)}</a></td><td><code>${e(defaultModel)}</code></td><td>${agy}</td><td>${e(people.join(", ") || "none")}</td></tr>`;
    }));
    return page("Roles", `${syncedBanner}<p class="muted">A role manages provider keys, a first-boot default model, and an optional seed config.yaml (models shown in the picker come from config.yaml). Roles make setup easy; they don't limit access. The provider key is readable by each user's agent, so anyone can reach what that key allows.</p>
      ${syncButton}
      <div class="scroll"><table><tr><th>Role</th><th>Default model</th><th>Antigravity</th><th>Assigned people</th></tr>${rows.join("") || `<tr><td colspan="4" class="muted">No roles yet.</td></tr>`}</table></div>
      <p>Everyone else gets: <code>${e(assignments.default ?? "nothing")}</code>.</p>
      <p><a href="/__af/admin/base-config">Edit the base config.yaml</a>: what a new account starts with when its role has no config.yaml, or it has no role.</p>
      <h2>Create a role</h2>
      <form method="get" action="/__af/admin/roles/new"><label for="name">Name</label><input id="name" type="text" name="name"><button>Continue</button></form>
      <h2>Assign someone who hasn't logged in yet</h2>
      <form method="post" action="/__af/admin/assign"><label for="a-email">Email</label><input id="a-email" type="text" name="email">
        <label for="a-role">Role</label><select id="a-role" name="role">${roleOptions(roles, null, "Remove assignment")}</select>
        <br><button>Save</button></form>`);
  });

  admin.post("/roles/sync-ai", async (c) => {
    const back = "/__af/admin/roles";
    if (!c.env.AI_PROXY) return problem("AI proxy is not configured (no AI_PROXY binding).", back);
    try {
      const result = await syncTeamsToAiProxy(c.env);
      await audit(c, "ai_proxy.sync_teams", "ai-proxy", { ...result });
      return seeOther("/__af/admin/roles?synced=1");
    } catch (err) {
      console.error(`[admin:ai-sync] ${err instanceof Error ? err.message : String(err)}`);
      return problem("Could not sync roles to AI Proxy. Check the logs and try again.", back);
    }
  });

  admin.post("/assign", async (c) => {
    const body = await c.req.parseBody();
    const email = String(body.email ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return problem("That isn't an email address.", "/__af/admin/roles");
    const error = await assign(c, email, String(body.role ?? ""));
    return error ? problem(error, "/__af/admin/roles") : seeOther("/__af/admin/roles");
  });

  admin.get("/base-config", async (c) => {
    const text = await loadBaseConfig(c.env.BACKUP_BUCKET);
    return page("Base config.yaml", `
      <p><a href="/__af/admin/roles">Back to roles</a></p>
      <p class="muted">Seeds each new account that has no config.yaml yet, on its first start, unless its role has a config.yaml of its own. Accounts that already have one keep it, including everyone restored from a backup: change those on the account's page.</p>
      ${text === null ? `<p class="muted">There is no base config.yaml yet.</p>` : ""}
      ${configForm("/__af/admin/base-config", text)}
      <h2>Environment variables for everyone</h2>
      <p class="muted">Written to every account's <code>.env</code> at its next boot, whatever its role: the place for a shared key that the base config.yaml names with <code>key_env</code>. A role's value of the same name replaces it, and a user's own replaces both.</p>
      ${envSection("/__af/admin/base-env", await envStatuses(c.env, { kind: "base" }))}`);
  });

  admin.post("/base-env", (c) => saveEnv(c, { kind: "base" }, "base", "/__af/admin/base-config"));

  admin.post("/base-config", async (c) => {
    const text = String((await c.req.parseBody()).config ?? "").replace(/\r\n/g, "\n");
    const check = checkConfigText(text);
    if (!check.ok) return problem(check.error, "/__af/admin/base-config");
    await saveBaseConfig(c.env.BACKUP_BUCKET, check.text);
    await audit(c, "base.config.save", "base", { bytes: new TextEncoder().encode(check.text).length });
    return seeOther("/__af/admin/roles");
  });

  // Registered before /roles/:name would match "new".
  admin.get("/roles/new", (c) => {
    const name = (c.req.query("name") ?? "").trim();
    if (!ROLE_RE.test(name)) return problem("Role names are letters, digits, dashes and underscores.", "/__af/admin/roles");
    return seeOther(`/__af/admin/roles/${encodeURIComponent(name)}`);
  });

  admin.get("/roles/:name/config", async (c) => {
    const role = c.req.param("name");
    if (!ROLE_RE.test(role)) return page("Unknown role", `<p>That isn't a role name.</p>`, 404);
    const text = await loadRoleConfig(c.env.BACKUP_BUCKET, role);
    const base = `/__af/admin/roles/${encodeURIComponent(role)}`;
    return page(`config.yaml: role ${role}`, `
      <p><a href="${base}">Back to role ${e(role)}</a></p>
      <p class="muted">Seeds each account in this role that has no config.yaml yet, on its first start. Accounts that already have one keep it: change those on the account's page.</p>
      ${text === null ? `<p class="muted">This role has no config.yaml yet.</p>` : ""}
      ${configForm(`${base}/config`, text)}`);
  });

  admin.post("/roles/:name/config", async (c) => {
    const role = c.req.param("name");
    const back = `/__af/admin/roles/${encodeURIComponent(role)}/config`;
    if (!ROLE_RE.test(role)) return problem("Role names are letters, digits, dashes and underscores.", "/__af/admin/roles");
    const text = String((await c.req.parseBody()).config ?? "").replace(/\r\n/g, "\n");
    const check = checkConfigText(text);
    if (!check.ok) return problem(check.error, back);
    await saveRoleConfig(c.env.BACKUP_BUCKET, role, check.text);
    await audit(c, "role.config.save", role, { bytes: new TextEncoder().encode(check.text).length });
    return seeOther(`/__af/admin/roles/${encodeURIComponent(role)}`);
  });

  admin.get("/roles/:name", async (c) => {
    const role = c.req.param("name");
    if (!ROLE_RE.test(role)) return page("Unknown role", `<p>That isn't a role name.</p>`, 404);
    const definition = await readDefinition(c.env.BACKUP_BUCKET, role);
    const providers = Array.isArray(definition?.providers) ? (definition.providers as GatewayProviderEntry[]) : [];
    const provider = providers[0];
    const statuses = provider ? await keyStatuses(c.env, "", role, [provider]) : {};
    const agyAccess = await loadAntigravityAccess(c.env.BACKUP_BUCKET);
    const agyChecked = agyAccess.roles.includes(role);
    const base = `/__af/admin/roles/${encodeURIComponent(role)}`;
    return page(`Role: ${role}`, `
      ${definition ? "" : `<p class="muted">New role. It's created when you save.</p>`}
      ${providers.length > 1 ? `<p class="warn">This role has ${providers.length} providers. This screen edits only the first.</p>` : ""}
      <form method="post" action="${base}">
        <label for="p-name">Provider name</label><input id="p-name" type="text" name="name" value="${e(provider?.name ?? "")}">
        <label for="p-url">Endpoint URL</label><input id="p-url" type="text" name="base_url" value="${e(provider?.base_url ?? "")}">
        <label for="p-gw">Gateway name</label><input id="p-gw" type="text" name="gateway_id" value="${e(provider?.gateway_id ?? "")}">
        <label for="p-mode">Key comes from</label><select id="p-mode" name="mode">
          <option value="api_token"${provider?.mode !== "user_env" ? " selected" : ""}>A shared key: set below, or a Worker secret</option>
          <option value="user_env"${provider?.mode === "user_env" ? " selected" : ""}>Each user: set on their page, or by them</option></select>
        <label for="p-cred">Worker secret to use if no key is set below</label>
        <input id="p-cred" type="text" name="credential" value="${e(provider?.credential ?? "")}" placeholder="CLOUDFLARE_AI_API_TOKEN">
        <label for="p-env">Variable name in the user's .env</label><input id="p-env" type="text" name="key_env" value="${e(provider?.key_env ?? "")}">
        <label for="p-default">Default model</label><input id="p-default" type="text" name="model" value="${e(provider?.model ?? "")}">
        <p class="muted">Used only on first boot if the user has no model chosen. Models shown in the picker come from <a href="${base}/config">the role's config.yaml</a>.</p>
        <button>Save role</button></form>
      ${provider ? `<h2>Key for this role</h2><p>${keyText(statuses[provider.name])}</p>
      <form method="post" action="${base}/key"><input type="hidden" name="provider" value="${e(provider.name)}">
        <label for="r-key">New key</label><input id="r-key" type="password" name="value" autocomplete="off">
        <button name="action" value="set">Save key</button><button name="action" value="clear">Remove this role's key</button></form>` : ""}
      <h2>config.yaml</h2>
      <p class="warn">Only the keys and the selected model come from this form. Models, endpoints, gateway names and headers are not written into config.yaml: the role's config.yaml sets those.</p>
      <p><a href="${base}/config">Edit the role's config.yaml</a></p>
      ${definition ? `<h2>Google Antigravity</h2>
      <p>Grant Google Antigravity access to everyone in this role. Manage all teams and users in <a href="/__af/admin/antigravity">Antigravity access</a>.</p>
      <form method="post" action="${base}/antigravity">
        <label class="check"><input type="checkbox" name="enabled" value="1"${agyChecked ? " checked" : ""}> Enable Google Antigravity for this role</label>
        <br><button>Save</button></form>` : ""}
      <h2>When changes take effect</h2>
      <p>Keys and environment variables apply at each assigned user's next boot. The config.yaml applies only to accounts that don't have one yet.</p>`);
  });

  admin.post("/roles/:name", async (c) => {
    const role = c.req.param("name");
    const back = `/__af/admin/roles/${encodeURIComponent(role)}`;
    if (!ROLE_RE.test(role)) return problem("Role names are letters, digits, dashes and underscores.", "/__af/admin/roles");
    const body = await c.req.parseBody();
    const field = (name: string) => String(body[name] ?? "").trim();
    const model = field("model");
    if (model && !MODEL_RE.test(model)) return problem(`That isn't a model ID: ${model}`, back);
    const definition = (await readDefinition(c.env.BACKUP_BUCKET, role)) ?? {};
    const existing = Array.isArray(definition.providers) ? (definition.providers as GatewayProviderEntry[]) : [];
    const previous = existing[0];
    const models: GatewayProviderEntry["models"] = {
      ...(previous?.models ?? {}),
      ...(model ? { [model]: previous?.models?.[model] ?? {} } : {}),
    };
    if (!model && !Object.keys(models).length) return problem("Enter a default model.", back);
    const entry = {
      ...previous,
      name: field("name"), mode: field("mode"), base_url: field("base_url"), key_env: field("key_env"), models,
      gateway_id: field("gateway_id") || undefined, credential: field("credential") || undefined, model: model || undefined,
      api_mode: previous?.api_mode ?? "chat_completions",
    };
    const parsed = validateProviders([entry, ...existing.slice(1)]);
    if (!parsed.ok) return problem(parsed.error.replace(/^entry\[0\]\./, ""), back);
    if (/YOUR_[A-Z0-9_]+/.test(JSON.stringify(entry))) return problem("Replace the YOUR_ placeholders first.", back);
    await c.env.BACKUP_BUCKET.put(`templates/${role}/template.json`, JSON.stringify({ ...definition, providers: parsed.entries }, null, 2));
    await audit(c, "role.save", role, {
      provider: entry.name, gateway: entry.gateway_id, default: entry.model,
    });
    await maybeAutoSyncAiProxy(c);
    return seeOther(back);
  });

  admin.post("/roles/:name/key", async (c) => {
    const role = c.req.param("name");
    const back = `/__af/admin/roles/${encodeURIComponent(role)}`;
    if (!ROLE_RE.test(role) || !(await readDefinition(c.env.BACKUP_BUCKET, role))) return problem("That role doesn't exist.", "/__af/admin/roles");
    return saveKey(c, { kind: "role", role }, role, back);
  });

  admin.post("/roles/:name/antigravity", async (c) => {
    const role = c.req.param("name");
    const back = `/__af/admin/roles/${encodeURIComponent(role)}`;
    if (!ROLE_RE.test(role) || !(await readDefinition(c.env.BACKUP_BUCKET, role))) return problem("That role doesn't exist.", "/__af/admin/roles");
    const enabled = String((await c.req.parseBody()).enabled ?? "") === "1";
    const current = await loadAntigravityAccess(c.env.BACKUP_BUCKET);
    const nextRoles = current.roles.filter((r) => r !== role);
    if (enabled) nextRoles.push(role);
    await saveAntigravityAccess(c.env.BACKUP_BUCKET, { roles: nextRoles, users: current.users });
    await audit(c, "antigravity.access.role", role, { enabled });
    return seeOther(back);
  });

  admin.get("/antigravity", async (c) => {
    const bucket = c.env.BACKUP_BUCKET;
    const [roles, assignments, access, userListing, activeSubs, overrideEmails] = await Promise.all([
      listRoles(bucket),
      loadAssignments(bucket),
      loadAntigravityAccess(bucket),
      bucket.list({ prefix: "users/", delimiter: "/" }),
      activeUsers(bucket),
      listOverrideEmails(bucket),
    ]);
    const subs = [...new Set([...(userListing.delimitedPrefixes ?? []).map((p) => p.split("/")[1]), ...activeSubs])];
    const loggedInUsers = await Promise.all(subs.map((sub) => readUser(c, sandboxFor, sub)));

    const userMap = new Map<string, { email: string; sub: string | null; role: string | null }>();
    for (const u of loggedInUsers) {
      if (!u.email) continue;
      const lower = u.email.toLowerCase();
      userMap.set(lower, { email: lower, sub: u.sub, role: u.effective?.role ?? null });
    }
    const extraEmails = new Set<string>([
      ...Object.keys(assignments?.users ?? {}).map((email) => email.toLowerCase()),
      ...overrideEmails,
      ...access.users.map((email) => email.toLowerCase()),
    ]);
    await Promise.all([...extraEmails].map(async (email) => {
      if (userMap.has(email) || !EMAIL_RE.test(email)) return;
      const override = await loadOverride(bucket, email).catch(() => null);
      const role = override?.role ?? pickTemplate(assignments, email, []);
      userMap.set(email, { email, sub: null, role });
    }));

    const users = [...userMap.values()].sort((a, b) => a.email.localeCompare(b.email));
    const savedBanner =
      c.req.query("saved") === "1"
        ? `<p style="color:#4ade80">Saved Google Antigravity access.</p>`
        : "";

    const roleRows = roles.map((r) => {
      const checked = access.roles.includes(r);
      const people = users.filter((u) => u.role === r).map((u) => u.email);
      return `<tr>
        <td><input type="checkbox" name="roles" value="${e(r)}" aria-label="Enable Antigravity for team ${e(r)}"${checked ? " checked" : ""}></td>
        <td><a href="/__af/admin/roles/${encodeURIComponent(r)}">${e(r)}</a></td>
        <td>${e(people.join(", ") || "none")}</td></tr>`;
    }).join("");

    const userRows = users.map((u) => {
      const directChecked = access.users.includes(u.email);
      const effective = antigravityLabel(access, u.email, u.role);
      const userCell = u.sub
        ? `<a href="/__af/admin/u/${encodeURIComponent(u.sub)}">${e(u.email)}</a>`
        : `${e(u.email)} <span class="muted">(not logged in yet)</span>`;
      return `<tr>
        <td><input type="checkbox" name="users" value="${e(u.email)}" aria-label="Enable Antigravity for ${e(u.email)}"${directChecked ? " checked" : ""}></td>
        <td>${userCell}</td>
        <td>${e(u.role ?? "none")}</td>
        <td>${e(effective)}</td></tr>`;
    }).join("");

    return page("Google Antigravity access", `${savedBanner}
      <p class="muted">Default-deny. A user gets Google Antigravity (both <code>agy --hub</code> inside Hermes and the <code>google.google-antigravity</code> extension in code-server) when either their own checkbox or their team (role) checkbox is checked. Changes take effect immediately.</p>
      <form method="post" action="/__af/admin/antigravity">
        <h2>Teams (Roles)</h2>
        <div class="scroll"><table><tr><th>Enabled</th><th>Team (Role)</th><th>Assigned users</th></tr>
          ${roleRows || `<tr><td colspan="3" class="muted">No roles yet.</td></tr>`}</table></div>
        <h2>Users</h2>
        <div class="scroll"><table><tr><th>Enabled</th><th>User</th><th>Team (Role)</th><th>Effective access</th></tr>
          ${userRows || `<tr><td colspan="4" class="muted">No users yet.</td></tr>`}</table></div>
        <button>Save access</button>
      </form>
      <h2>Pre-enable a user by email</h2>
      <form method="post" action="/__af/admin/antigravity/add-user">
        <label for="agy-add-email">Email</label>
        <input id="agy-add-email" type="text" name="email" placeholder="user@example.com">
        <br><button>Add and enable user</button>
      </form>`);
  });

  admin.post("/antigravity", async (c) => {
    const back = "/__af/admin/antigravity";
    const form = await c.req.formData();
    const rawRoles = form.getAll("roles").map((v) => String(v).trim()).filter(Boolean);
    const rawUsers = form.getAll("users").map((v) => String(v).trim().toLowerCase()).filter(Boolean);
    const knownRoles = new Set(await listRoles(c.env.BACKUP_BUCKET));
    for (const r of rawRoles) {
      if (!ROLE_RE.test(r) || !knownRoles.has(r)) {
        return problem(`That role doesn't exist: ${r}`, back);
      }
    }
    for (const u of rawUsers) {
      if (!EMAIL_RE.test(u)) {
        return problem(`That isn't an email address: ${u}`, back);
      }
    }
    const saved = await saveAntigravityAccess(c.env.BACKUP_BUCKET, { roles: rawRoles, users: rawUsers });
    await audit(c, "antigravity.access.save", "antigravity", { roles: saved.roles, users: saved.users });
    return seeOther("/__af/admin/antigravity?saved=1");
  });

  admin.post("/antigravity/add-user", async (c) => {
    const back = "/__af/admin/antigravity";
    const email = String((await c.req.parseBody()).email ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return problem("That isn't an email address.", back);
    const current = await loadAntigravityAccess(c.env.BACKUP_BUCKET);
    await saveAntigravityAccess(c.env.BACKUP_BUCKET, { roles: current.roles, users: [...current.users, email] });
    await audit(c, "antigravity.access.add_user", email);
    return seeOther("/__af/admin/antigravity?saved=1");
  });

  admin.get("/audit", async (c) => {
    const listing = await c.env.BACKUP_BUCKET.list({ prefix: AUDIT_PREFIX, limit: 100 });
    const records = await Promise.all(listing.objects.map(async (o) => (await c.env.BACKUP_BUCKET.get(o.key))?.json<AuditRecord>()));
    const rows = records.filter(Boolean).map((r) => `<tr><td>${when(r!.at)}</td><td>${e(r!.actor)}</td><td>${e(r!.action)}</td><td>${e(r!.target)}</td>
      <td><code>${r!.detail ? e(JSON.stringify(r!.detail)) : ""}</code></td></tr>`).join("");
    return page("Audit", `<p class="muted">The newest 100 changes. Records can't be changed from here, and never include a key.</p>
      <div class="scroll"><table><tr><th>When</th><th>Who</th><th>What</th><th>Target</th><th>Detail</th></tr>${rows || `<tr><td colspan="5" class="muted">Nothing yet.</td></tr>`}</table></div>`);
  });

  async function maybeAutoSyncAiProxy(c: Ctx): Promise<void> {
    if (!c.env.AI_PROXY) return;
    try {
      await syncTeamsToAiProxy(c.env);
    } catch (err) {
      console.warn(`[admin:ai-auto-sync] ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function assign(c: Ctx, email: string, role: string): Promise<string | null> {
    if (role && !(await readDefinition(c.env.BACKUP_BUCKET, role))) return "That role doesn't exist.";
    const assignments: Assignments = (await loadAssignments(c.env.BACKUP_BUCKET)) ?? {};
    const users = Object.fromEntries(Object.entries(assignments.users ?? {}).filter(([u]) => u.toLowerCase() !== email.toLowerCase()));
    if (role) users[email.toLowerCase()] = role;
    await c.env.BACKUP_BUCKET.put("config/assignments.json", JSON.stringify({ ...assignments, users }, null, 2));
    await audit(c, role ? "role.assign" : "role.unassign", email, role ? { role } : undefined);
    await maybeAutoSyncAiProxy(c);
    return null;
  }

  async function saveKey(c: Ctx, scope: KeyScope, target: string, back: string): Promise<Response> {
    const body = await c.req.parseBody();
    const provider = String(body.provider ?? "");
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(provider)) return problem("That provider name isn't valid.", back);
    if (body.action === "clear") {
      await clearProviderKey(c.env, scope, provider);
      await audit(c, "key.clear", target, { scope: scope.kind, provider });
      return seeOther(back);
    }
    const value = String(body.value ?? "").trim();
    if (!value) return problem("Enter a key, or use remove.", back);
    if (value.length > MAX_KEY_LENGTH || /[\r\n]/.test(value)) return problem("A key is a single line of up to 4096 characters.", back);
    await setProviderKey(c.env, scope, provider, value);
    await audit(c, "key.set", target, { scope: scope.kind, provider });
    return seeOther(back);
  }

  async function saveEnv(c: Ctx, scope: EnvScope, target: string, back: string): Promise<Response> {
    const body = await c.req.parseBody();
    const name = String(body.name ?? "").trim();
    const nameError = validateEnvName(name);
    if (nameError) return problem(nameError, back);
    if (body.action === "clear") {
      await clearEnvValue(c.env, scope, name);
      await audit(c, "env.clear", target, { scope: scope.kind, name });
      return seeOther(back);
    }
    const value = String(body.value ?? "").trim();
    if (!value) return problem("Enter a value, or use remove.", back);
    if (value.length > MAX_KEY_LENGTH || /[\r\n]/.test(value)) return problem("A value is a single line of up to 4096 characters.", back);
    await setEnvValue(c.env, scope, name, value);
    await audit(c, "env.set", target, { scope: scope.kind, name });
    return seeOther(back);
  }
}
