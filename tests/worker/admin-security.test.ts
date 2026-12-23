import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { AccessIdentity } from "../../src/access";
import { adminScreens } from "../../src/admin";
import { validateEnvName } from "../../src/credentials";
import type { Env } from "../../src/env";

function makeAdminApp() {
  const objects = new Map<string, string>();
  const kvStore = new Map<string, { value: string; metadata: unknown }>();
  const env = {
    MASTER_KEY: "m".repeat(40),
    BACKUP_BUCKET: {
      get: async (key: string) => (objects.has(key) ? { json: async () => JSON.parse(objects.get(key)!), text: async () => objects.get(key)! } : null),
      put: async (key: string, value: string) => void objects.set(key, value),
      delete: async (key: string) => void objects.delete(key),
      list: async () => ({ delimitedPrefixes: [], objects: [] }),
    },
    CREDENTIALS_KV: {
      get: async (k: string) => kvStore.get(k)?.value ?? null,
      put: async (k: string, value: string, o?: { metadata?: unknown }) => void kvStore.set(k, { value, metadata: o?.metadata }),
      delete: async (k: string) => void kvStore.delete(k),
      list: async () => ({ keys: [], list_complete: true }),
    },
  } as unknown as Env;

  const app = new Hono<{ Bindings: Env; Variables: { identity: AccessIdentity; jwt: string } }>();
  app.use("*", async (c, next) => {
    c.set("identity", { sub: "admin-1", email: "admin@example.com", issuer: "https://team.cloudflareaccess.com" });
    c.set("jwt", "jwt");
    await next();
  });
  adminScreens(app, () => ({ describe: async () => ({ identity: "user@example.com" }) }) as never, async () => []);
  return { app, env, objects, kvStore };
}

describe("admin security controls", () => {
  it("omits credential and mode from role.save audit records (LOW-05)", async () => {
    const { app, env, objects } = makeAdminApp();
    const form = new URLSearchParams({
      name: "cf-gw",
      mode: "api_token",
      base_url: "https://gateway.ai.cloudflare.com/v1/acct/gw1/compat",
      key_env: "CF_GW_KEY",
      gateway_id: "gw1",
      credential: "MY_SECRET_NAME",
      model: "openai/gpt-4o",
    });
    const res = await app.request(
      "https://agents.example.com/roles/eng",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: form.toString(),
      },
      env,
    );
    expect(res.status).toBe(303);
    const auditKey = [...objects.keys()].find((k) => k.startsWith("audit/"));
    expect(auditKey).toBeDefined();
    const record = JSON.parse(objects.get(auditKey!)!) as { action: string; detail: Record<string, unknown> };
    expect(record.action).toBe("role.save");
    expect(record.detail).toEqual({
      provider: "cf-gw",
      gateway: "gw1",
      default: "openai/gpt-4o",
    });
    expect("credential" in record.detail).toBe(false);
    expect("mode" in record.detail).toBe(false);
  });

  it("rejects reserved env variable names in saveEnv (MEDIUM-14)", async () => {
    const { app, env, kvStore } = makeAdminApp();
    for (const badName of ["LD_PRELOAD", "PATH", "HERMES_HOME", "CF_ACCESS_ID", "__proto__"]) {
      const form = new URLSearchParams({ name: badName, value: "bad", action: "set" });
      const res = await app.request(
        "https://agents.example.com/base-env",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
          body: form.toString(),
        },
        env,
      );
      expect(res.status).toBe(400);
    }
    expect(kvStore.size).toBe(0);

    const goodForm = new URLSearchParams({ name: "OPENAI_API_KEY", value: "sk-123", action: "set" });
    const ok = await app.request(
      "https://agents.example.com/base-env",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", Origin: "https://agents.example.com" },
        body: goodForm.toString(),
      },
      env,
    );
    expect(ok.status).toBe(303);
    expect(kvStore.size).toBe(1);
  });

  it("validateEnvName allows legitimate keys and blocks reserved/dangerous names", () => {
    for (const ok of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CF_KEY", "CLOUDFLARE_API_TOKEN"]) {
      expect(validateEnvName(ok)).toBeNull();
    }
    for (const bad of ["__proto__", "constructor", "prototype", "PATH", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PYTHONHOME", "HERMES_X", "CF_ACCESS_X", "MASTER_KEY", ""]) {
      expect(validateEnvName(bad)).toBeTruthy();
    }
  });
});
