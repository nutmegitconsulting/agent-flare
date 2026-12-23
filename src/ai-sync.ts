/**
 * Non-destructive synchronization of Agent Flare roles, assignments, and role
 * overrides into a co-deployed cf-ai-proxy Worker (`env.AI_PROXY`).
 *
 * Never copies plaintext API keys or secrets; AI Gateway tokens remain
 * write-only encrypted in cf-ai-proxy's MODEL_CATALOG_KV.
 */
import type { UserOverride } from "./effective";
import type { Env } from "./env";
import type { GatewayProviderEntry } from "./providers";
import { loadAssignments, type TemplateDefinition } from "./templates";

const ROLE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const OVERRIDES_PREFIX = "config/overrides/";

export interface AiProxySyncRole {
  id: string;
  name: string;
  gateway_id?: string;
}

export interface AiProxySyncPayload {
  roles: AiProxySyncRole[];
  assignments: {
    default?: string;
    users: Record<string, string>;
    domains: Record<string, string>;
  };
  prune: false;
}

export interface AiProxySyncResult {
  ok: true;
  created_teams: number;
  existing_teams: number;
  total_teams: number;
  synced_users: number;
  synced_domains: number;
  default_team: string | null;
  group_rules_skipped: number;
}

async function listAllRoleNames(bucket: R2Bucket): Promise<string[]> {
  const names = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: "templates/", delimiter: "/", cursor });
    for (const prefix of page.delimitedPrefixes) {
      const name = prefix.split("/")[1] ?? "";
      if (ROLE_RE.test(name)) names.add(name);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return [...names].sort();
}

async function loadRoleOverrides(bucket: R2Bucket): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: OVERRIDES_PREFIX, cursor });
    for (const obj of page.objects) {
      if (!obj.key.endsWith(".json")) continue;
      const email = obj.key.slice(OVERRIDES_PREFIX.length, -".json".length).trim().toLowerCase();
      if (!email) continue;
      const raw = await bucket.get(obj.key);
      if (!raw) continue;
      try {
        const parsed = (await raw.json()) as UserOverride;
        const role = typeof parsed?.role === "string" ? parsed.role.trim() : "";
        if (role && ROLE_RE.test(role)) {
          out[email] = role;
        }
      } catch {
        // Ignore malformed override JSON.
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

export async function buildAiProxySyncPayload(
  bucket: R2Bucket,
): Promise<{ payload: AiProxySyncPayload; groupRulesSkipped: number }> {
  const [roleNames, assignments, overrideRoles] = await Promise.all([
    listAllRoleNames(bucket),
    loadAssignments(bucket),
    loadRoleOverrides(bucket),
  ]);

  const roles: AiProxySyncRole[] = [];
  for (const name of roleNames) {
    const obj = await bucket.get(`templates/${name}/template.json`);
    if (!obj) continue;
    let gatewayId: string | undefined;
    try {
      const def = (await obj.json()) as TemplateDefinition;
      const providers = Array.isArray(def?.providers) ? (def.providers as GatewayProviderEntry[]) : [];
      const firstGw = typeof providers[0]?.gateway_id === "string" ? providers[0].gateway_id.trim() : "";
      if (firstGw && ROLE_RE.test(firstGw)) {
        gatewayId = firstGw;
      }
    } catch {
      // Malformed template.json still syncs role by ID if needed.
    }
    roles.push({
      id: name,
      name,
      ...(gatewayId ? { gateway_id: gatewayId } : {}),
    });
  }

  const users: Record<string, string> = {};
  for (const [k, v] of Object.entries(assignments?.users ?? {})) {
    const email = k.trim().toLowerCase();
    const role = typeof v === "string" ? v.trim() : "";
    if (email && role) users[email] = role;
  }
  // Per-user role overrides win over config/assignments.json.
  for (const [email, role] of Object.entries(overrideRoles)) {
    users[email] = role;
  }

  const domains: Record<string, string> = {};
  for (const [k, v] of Object.entries(assignments?.domains ?? {})) {
    const domain = k.trim().toLowerCase();
    const role = typeof v === "string" ? v.trim() : "";
    if (domain && role) domains[domain] = role;
  }

  const defaultRole = typeof assignments?.default === "string" ? assignments.default.trim() : "";
  const groupRulesSkipped = Object.keys(assignments?.groups ?? {}).length;

  return {
    payload: {
      roles,
      assignments: {
        ...(defaultRole ? { default: defaultRole } : {}),
        users,
        domains,
      },
      prune: false,
    },
    groupRulesSkipped,
  };
}

export async function syncTeamsToAiProxy(env: Env): Promise<AiProxySyncResult> {
  if (!env.AI_PROXY) {
    throw new Error("AI proxy is not configured (no AI_PROXY binding)");
  }
  const { payload, groupRulesSkipped } = await buildAiProxySyncPayload(env.BACKUP_BUCKET);
  const res = await env.AI_PROXY.fetch(
    new Request("https://ai-proxy.internal/admin/sync-teams", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-AF-Admin": "1",
      },
      body: JSON.stringify(payload),
    }),
  );
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    throw new Error(`AI proxy sync failed (HTTP ${res.status}): ${detail || "unknown error"}`);
  }
  const data = (await res.json()) as Omit<AiProxySyncResult, "group_rules_skipped">;
  return {
    ...data,
    group_rules_skipped: groupRulesSkipped,
  };
}
