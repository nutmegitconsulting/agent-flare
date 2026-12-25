import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { AccessIdentity } from "../../src/access";
import { adminScreens } from "../../src/admin";
import {
  ANTIGRAVITY_ACCESS_KEY,
  loadAntigravityAccess,
  normalizeAntigravityAccess,
  resolveAntigravityAccess,
  saveAntigravityAccess,
} from "../../src/antigravity-access";
import type { Env } from "../../src/env";

function makeBucket(initial: Record<string, unknown> = {}) {
  const objects = new Map<string, string>(
    Object.entries(initial).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
  );
  const bucket = {
    get: async (key: string) =>
      objects.has(key)
        ? { json: async () => JSON.parse(objects.get(key)!), text: async () => objects.get(key)! }
        : null,
    put: async (key: string, value: string) => {
      objects.set(key, value);
    },
    delete: async (key: string) => {
      objects.delete(key);
    },
    list: async (opts?: { prefix?: string; delimiter?: string }) => {
      const prefix = opts?.prefix ?? "";
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix));
      if (opts?.delimiter) {
        const delimSet = new Set<string>();
        const objs: { key: string }[] = [];
        for (const k of keys) {
          const rest = k.slice(prefix.length);
          const idx = rest.indexOf(opts.delimiter);
          if (idx >= 0) delimSet.add(prefix + rest.slice(0, idx + 1));
          else objs.push({ key: k });
        }
        return { delimitedPrefixes: [...delimSet].sort(), objects: objs, truncated: false };
      }
      return { delimitedPrefixes: [], objects: keys.sort().map((key) => ({ key })), truncated: false };
    },
  } as unknown as R2Bucket;
  return { bucket, objects };
}

function makeAdminApp(initial: Record<string, unknown> = {}, usersBySub: Record<string, string> = {}) {
  const { bucket, objects } = makeBucket(initial);
  const env = {
    MASTER_KEY: "m".repeat(40),
    BACKUP_BUCKET: bucket,
    CREDENTIALS_KV: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
      list: async () => ({ keys: [], list_complete: true }),
    },
  } as unknown as Env;

  const app = new Hono<{ Bindings: Env; Variables: { identity: AccessIdentity; jwt: string } }>();
  app.use("*", async (c, next) => {
    c.set("identity", { sub: "admin-1", email: "admin@example.com", issuer: "https://team.cloudflareaccess.com" });
    c.set("jwt", "jwt");
    await next();
  });
  adminScreens(
    app,
    (_env, sub) =>
      ({
        describe: async () => ({
          identity: usersBySub[sub] ?? null,
          groups: [],
          status: { state: "ready" },
          lease: { state: "parked" },
          parked: true,
          config: null,
          lastRestore: null,
        }),
      }) as never,
    async () => [],
  );
  return { app, env, objects, bucket };
}

const id = (email: string): AccessIdentity => ({
  sub: `sub-${email}`,
  email,
  issuer: "https://team.cloudflareaccess.com",
});

describe("antigravity access resolution", () => {
  it("fails closed when config is absent or malformed", async () => {
    const empty = makeBucket();
    expect(await loadAntigravityAccess(empty.bucket)).toEqual({ roles: [], users: [] });
    expect(await resolveAntigravityAccess({ BACKUP_BUCKET: empty.bucket }, id("alice@example.com"))).toEqual({
      allowed: false,
      source: "none",
      role: null,
    });

    const malformed = makeBucket({ [ANTIGRAVITY_ACCESS_KEY]: "{not-json" });
    expect(await loadAntigravityAccess(malformed.bucket)).toEqual({ roles: [], users: [] });
  });

  it("normalizes, deduplicates, sorts, and drops invalid entries", () => {
    expect(
      normalizeAntigravityAccess({
        roles: [" eng ", "eng", "bad role!", "ops"],
        users: ["Alice@Example.com", "alice@example.com", "not-an-email", "bob@example.com"],
      }),
    ).toEqual({
      roles: ["eng", "ops"],
      users: ["alice@example.com", "bob@example.com"],
    });
  });

  it("grants access by direct user email (case-insensitive)", async () => {
    const { bucket } = makeBucket();
    await saveAntigravityAccess(bucket, { roles: [], users: ["Alice@Example.com"] });
    expect(await resolveAntigravityAccess({ BACKUP_BUCKET: bucket }, id("alice@example.com"))).toEqual({
      allowed: true,
      source: "user",
      role: null,
    });
    expect(await resolveAntigravityAccess({ BACKUP_BUCKET: bucket }, id("bob@example.com"))).toEqual({
      allowed: false,
      source: "none",
      role: null,
    });
  });

  it("grants access by team/role via assignments, overrides, domains, default, and Access groups", async () => {
    const { bucket } = makeBucket({
      [ANTIGRAVITY_ACCESS_KEY]: { roles: ["eng", "beta"], users: [] },
      "config/assignments.json": {
        users: { "direct@example.com": "eng" },
        groups: { "Engineering": "eng" },
        domains: { "corp.test": "beta" },
        default: "viewer",
      },
      "config/overrides/override@example.com.json": { role: "eng" },
    });

    expect(await resolveAntigravityAccess({ BACKUP_BUCKET: bucket }, id("direct@example.com"))).toEqual({
      allowed: true,
      source: "role",
      role: "eng",
    });

    expect(await resolveAntigravityAccess({ BACKUP_BUCKET: bucket }, id("override@example.com"))).toEqual({
      allowed: true,
      source: "role",
      role: "eng",
    });

    expect(await resolveAntigravityAccess({ BACKUP_BUCKET: bucket }, id("someone@corp.test"))).toEqual({
      allowed: true,
      source: "role",
      role: "beta",
    });

    const fetcher = vi.fn(async () =>
      Response.json({ groups: [{ name: "Engineering" }] }),
    );
    expect(
      await resolveAntigravityAccess({ BACKUP_BUCKET: bucket }, id("grp@other.test"), "jwt-token", fetcher),
    ).toEqual({
      allowed: true,
      source: "role",
      role: "eng",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);

    const noGroupFetcher = vi.fn(async () => Response.json({ groups: [] }));
    expect(
      await resolveAntigravityAccess({ BACKUP_BUCKET: bucket }, id("nobody@other.test"), "jwt-token", noGroupFetcher),
    ).toEqual({
      allowed: false,
      source: "none",
      role: "viewer",
    });
  });
});

describe("admin /antigravity control pane", () => {
  it("renders teams and users checkboxes with effective access status", async () => {
    const { app, env } = makeAdminApp(
      {
        "templates/eng/template.json": { providers: [] },
        "templates/sales/template.json": { providers: [] },
        "config/assignments.json": { users: { "alice@example.com": "eng", "bob@example.com": "sales" } },
        "users/u-alice/index.json": [],
        [ANTIGRAVITY_ACCESS_KEY]: { roles: ["eng"], users: ["preenabled@example.com"] },
      },
      { "u-alice": "alice@example.com" },
    );

    const res = await app.request("https://agents.example.com/antigravity", undefined, env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Google Antigravity access");
    expect(html).toContain('name="roles" value="eng"');
    expect(html).toContain('name="roles" value="sales"');
    expect(html).toContain('name="users" value="alice@example.com"');
    expect(html).toContain("Allowed (via team eng)");
    expect(html).toContain("preenabled@example.com");
    expect(html).toContain("not logged in yet");
    expect(html).toContain("Disabled");
  });

  it("saves 0, 1, and multiple checked roles and users via formData and writes audit records", async () => {
    const { app, env, objects } = makeAdminApp({
      "templates/eng/template.json": { providers: [] },
      "templates/ops/template.json": { providers: [] },
    });

    // Multiple roles + multiple users
    const multi = new URLSearchParams();
    multi.append("roles", "ops");
    multi.append("roles", "eng");
    multi.append("users", "Bob@Example.com");
    multi.append("users", "alice@example.com");
    const resMulti = await app.request(
      "https://agents.example.com/antigravity",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: multi.toString(),
      },
      env,
    );
    expect(resMulti.status).toBe(303);
    expect(resMulti.headers.get("location")).toBe("/__af/admin/antigravity?saved=1");
    expect(JSON.parse(objects.get(ANTIGRAVITY_ACCESS_KEY)!)).toEqual({
      roles: ["eng", "ops"],
      users: ["alice@example.com", "bob@example.com"],
    });

    // Single user
    const single = new URLSearchParams({ users: "alice@example.com" });
    const resSingle = await app.request(
      "https://agents.example.com/antigravity",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: single.toString(),
      },
      env,
    );
    expect(resSingle.status).toBe(303);
    expect(JSON.parse(objects.get(ANTIGRAVITY_ACCESS_KEY)!)).toEqual({
      roles: [],
      users: ["alice@example.com"],
    });

    // Zero checked (all disabled)
    const resNone = await app.request(
      "https://agents.example.com/antigravity",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: "",
      },
      env,
    );
    expect(resNone.status).toBe(303);
    expect(JSON.parse(objects.get(ANTIGRAVITY_ACCESS_KEY)!)).toEqual({ roles: [], users: [] });

    const auditKeys = [...objects.keys()].filter((k) => k.startsWith("audit/"));
    expect(auditKeys.length).toBe(3);
    const first = JSON.parse(objects.get(auditKeys[0])!) as { action: string; target: string };
    expect(first.action).toBe("antigravity.access.save");
    expect(first.target).toBe("antigravity");
  });

  it("rejects unknown roles and invalid emails on POST /antigravity", async () => {
    const { app, env } = makeAdminApp({ "templates/eng/template.json": { providers: [] } });
    const badRole = await app.request(
      "https://agents.example.com/antigravity",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: new URLSearchParams({ roles: "nope" }).toString(),
      },
      env,
    );
    expect(badRole.status).toBe(400);

    const badEmail = await app.request(
      "https://agents.example.com/antigravity",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: new URLSearchParams({ users: "bad" }).toString(),
      },
      env,
    );
    expect(badEmail.status).toBe(400);
  });

  it("supports pre-enabling a user via POST /antigravity/add-user and per-user/role toggles", async () => {
    const { app, env, objects } = makeAdminApp(
      { "templates/eng/template.json": { providers: [] } },
      { "u-1": "alice@example.com" },
    );

    const addRes = await app.request(
      "https://agents.example.com/antigravity/add-user",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: new URLSearchParams({ email: "NewUser@Example.com" }).toString(),
      },
      env,
    );
    expect(addRes.status).toBe(303);
    expect(JSON.parse(objects.get(ANTIGRAVITY_ACCESS_KEY)!)).toEqual({
      roles: [],
      users: ["newuser@example.com"],
    });

    const userOn = await app.request(
      "https://agents.example.com/u/u-1/antigravity",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: new URLSearchParams({ enabled: "1" }).toString(),
      },
      env,
    );
    expect(userOn.status).toBe(303);
    expect(JSON.parse(objects.get(ANTIGRAVITY_ACCESS_KEY)!)).toEqual({
      roles: [],
      users: ["alice@example.com", "newuser@example.com"],
    });

    const roleOn = await app.request(
      "https://agents.example.com/roles/eng/antigravity",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: new URLSearchParams({ enabled: "1" }).toString(),
      },
      env,
    );
    expect(roleOn.status).toBe(303);
    expect(JSON.parse(objects.get(ANTIGRAVITY_ACCESS_KEY)!)).toEqual({
      roles: ["eng"],
      users: ["alice@example.com", "newuser@example.com"],
    });

    const roleOff = await app.request(
      "https://agents.example.com/roles/eng/antigravity",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: "",
      },
      env,
    );
    expect(roleOff.status).toBe(303);
    expect(JSON.parse(objects.get(ANTIGRAVITY_ACCESS_KEY)!)).toEqual({
      roles: [],
      users: ["alice@example.com", "newuser@example.com"],
    });
  });
});
