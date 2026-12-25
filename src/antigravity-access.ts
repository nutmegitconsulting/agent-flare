/**
 * Default-deny access control for Google Antigravity (`agy --hub` in Hermes and the
 * `google.google-antigravity` extension in code-server).
 *
 * Stored in R2 at `config/antigravity-access.json` as `{ roles: string[], users: string[] }`.
 * Non-secret config: holds role names and email addresses only.
 * Missing or malformed config fails closed (nobody has access).
 */
import type { AccessIdentity } from "./access";
import { loadOverride } from "./effective";
import type { Env } from "./env";
import { fetchAccessGroups, loadAssignments, pickTemplate } from "./templates";

export const ANTIGRAVITY_ACCESS_KEY = "config/antigravity-access.json";

const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EMAIL_RE = /^[^\s@<>"']{1,128}@[^\s@<>"']{1,128}$/;

export interface AntigravityAccessConfig {
  roles: string[];
  users: string[];
}

export interface AntigravityAccessDecision {
  allowed: boolean;
  source: "user" | "role" | "none";
  role: string | null;
}

export function normalizeAntigravityAccess(
  input: Partial<AntigravityAccessConfig> | null | undefined,
): AntigravityAccessConfig {
  const roles = new Set<string>();
  const users = new Set<string>();
  if (Array.isArray(input?.roles)) {
    for (const raw of input.roles) {
      if (typeof raw !== "string") continue;
      const role = raw.trim();
      if (ROLE_RE.test(role)) roles.add(role);
    }
  }
  if (Array.isArray(input?.users)) {
    for (const raw of input.users) {
      if (typeof raw !== "string") continue;
      const email = raw.trim().toLowerCase();
      if (EMAIL_RE.test(email)) users.add(email);
    }
  }
  return {
    roles: [...roles].sort(),
    users: [...users].sort(),
  };
}

export async function loadAntigravityAccess(
  bucket: R2Bucket | undefined | null,
): Promise<AntigravityAccessConfig> {
  if (!bucket || typeof bucket.get !== "function") {
    return { roles: [], users: [] };
  }
  try {
    const object = await bucket.get(ANTIGRAVITY_ACCESS_KEY);
    if (!object) return { roles: [], users: [] };
    const parsed = (await object.json()) as Partial<AntigravityAccessConfig> | null;
    if (!parsed || typeof parsed !== "object") return { roles: [], users: [] };
    return normalizeAntigravityAccess(parsed);
  } catch {
    return { roles: [], users: [] };
  }
}

export async function saveAntigravityAccess(
  bucket: R2Bucket,
  config: Partial<AntigravityAccessConfig>,
): Promise<AntigravityAccessConfig> {
  const normalized = normalizeAntigravityAccess(config);
  await bucket.put(ANTIGRAVITY_ACCESS_KEY, JSON.stringify(normalized, null, 2));
  return normalized;
}

export async function resolveAntigravityAccess(
  env: Pick<Env, "BACKUP_BUCKET">,
  identity: AccessIdentity,
  jwt?: string,
  fetcher?: typeof fetch,
): Promise<AntigravityAccessDecision> {
  const config = await loadAntigravityAccess(env.BACKUP_BUCKET);
  const email = identity.email.trim().toLowerCase();
  if (config.users.includes(email)) {
    return { allowed: true, source: "user", role: null };
  }
  if (config.roles.length === 0) {
    return { allowed: false, source: "none", role: null };
  }

  const override = await loadOverride(env.BACKUP_BUCKET, email).catch(() => null);
  const assignments = await loadAssignments(env.BACKUP_BUCKET).catch(() => null);

  let role: string | null = null;
  if (override?.role) {
    role = override.role;
  } else {
    const directRole = pickTemplate({ users: assignments?.users }, email, []);
    if (directRole) {
      role = directRole;
    } else {
      let groups: string[] = [];
      if (
        assignments?.groups &&
        Object.keys(assignments.groups).length > 0 &&
        identity.issuer &&
        jwt
      ) {
        groups = await fetchAccessGroups(identity.issuer, jwt, fetcher);
      }
      role = pickTemplate(assignments, email, groups);
    }
  }

  if (role && config.roles.includes(role)) {
    return { allowed: true, source: "role", role };
  }
  return { allowed: false, source: "none", role };
}
