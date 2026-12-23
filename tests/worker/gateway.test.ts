import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

const { SandboxGateway, AiProxyGateway, sandboxKeyFor } = await import("../../src/gateway");

function gateway(
  sub: string | undefined,
  binding?: { fetch: (request: Request) => Promise<Response> },
  email?: string,
) {
  const Gateway = SandboxGateway as unknown as new (ctx: unknown, env: unknown) => { fetch(request: Request): Promise<Response> };
  return new Gateway({ props: sub ? { sub, ...(email ? { email } : {}) } : undefined }, { DEV_SANDBOX: binding });
}

describe("SandboxGateway", () => {
  it("stamps the key from the verified identity and drops what the container sent", async () => {
    const seen: Request[] = [];
    const reply = new Response("{}");
    const binding = { fetch: async (request: Request) => (seen.push(request), reply) };
    const response = await gateway("User-123", binding, "alice@example.com").fetch(new Request("http://cfsandbox.internal/exec", {
      method: "POST",
      body: '{"command":"id"}',
      headers: {
        "X-Sandbox-Key": "someone-else",
        "X-Sandbox-Surface": "evil",
        "X-AF-User": "spoof",
        "X-AF-Surface": "hermes",
        Authorization: "Bearer x",
        Cookie: "sid=secret",
        "Cf-Container-Target-Port": "9120",
        "CF-Access-Client-Id": "a",
        "CF-Access-Client-Secret": "b",
        "CF-Access-Jwt-Assertion": "jwt",
      },
    }));
    expect(response).toBe(reply);
    expect(seen[0].headers.get("X-Sandbox-Key")).toBe(sandboxKeyFor("User-123"));
    expect(seen[0].headers.get("X-Sandbox-User-Email")).toBe("alice@example.com");
    expect(seen[0].headers.get("X-Sandbox-Surface")).toBeNull();
    expect(seen[0].headers.get("X-AF-User")).toBeNull();
    expect(seen[0].headers.get("X-AF-Surface")).toBeNull();
    expect(seen[0].headers.get("Authorization")).toBeNull();
    expect(seen[0].headers.get("Cookie")).toBeNull();
    expect(seen[0].headers.get("Cf-Container-Target-Port")).toBeNull();
    expect(seen[0].headers.get("CF-Access-Client-Id")).toBeNull();
    expect(seen[0].headers.get("CF-Access-Client-Secret")).toBeNull();
    expect(seen[0].headers.get("CF-Access-Jwt-Assertion")).toBeNull();
    expect(await seen[0].text()).toBe('{"command":"id"}');
  });

  it("passes the shell's WebSocket upgrade through with the same stamped key", async () => {
    const seen: Request[] = [];
    const reply = new Response(null, { status: 200 });
    const binding = { fetch: async (request: Request) => (seen.push(request), reply) };
    const response = await gateway("user-123", binding).fetch(new Request("http://cfsandbox.internal/pty?cols=90&rows=25&cwd=%2Fworkspace", {
      headers: { Upgrade: "websocket", "X-Sandbox-Key": "someone-else--default" },
    }));
    expect(response).toBe(reply);
    expect(seen[0].method).toBe("GET");
    expect(new URL(seen[0].url).search).toBe("?cols=90&rows=25&cwd=%2Fworkspace");
    expect(seen[0].headers.get("Upgrade")).toBe("websocket");
    expect(seen[0].headers.get("X-Sandbox-Key")).toBe("af-user-123");
  });

  it("refuses when the feature is off or there is no identity", async () => {
    expect((await gateway("user-123").fetch(new Request("http://cfsandbox.internal/home"))).status).toBe(503);
    expect((await gateway(undefined, { fetch: async () => new Response() }).fetch(new Request("http://cfsandbox.internal/home"))).status).toBe(500);
  });
});

function aiProxyGateway(
  sub: string | undefined,
  binding?: { fetch: (request: Request) => Promise<Response> },
  email?: string,
) {
  const Gateway = AiProxyGateway as unknown as new (ctx: unknown, env: unknown) => { fetch(request: Request): Promise<Response> };
  return new Gateway({ props: sub ? { sub, ...(email ? { email } : {}) } : undefined }, { AI_PROXY: binding });
}

describe("AiProxyGateway", () => {
  it("stamps verified X-AF-User and X-AF-Surface: hermes and strips container auth headers", async () => {
    const seen: Request[] = [];
    const reply = new Response('{"object":"list","data":[]}');
    const binding = { fetch: async (request: Request) => (seen.push(request), reply) };
    const response = await aiProxyGateway("user-abc", binding, "alice@example.com").fetch(new Request("http://ai.internal/v1/chat/completions", {
      method: "POST",
      body: '{"model":"gpt-4o"}',
      headers: {
        "X-AF-User": "spoofed",
        "X-AF-Surface": "vscode",
        "X-AF-Admin": "1",
        "X-Sandbox-Key": "spoof-key",
        "Cf-Container-Target-Port": "8080",
        Authorization: "Bearer secret",
        Cookie: "c=1",
        "CF-Access-Client-Id": "id",
        "CF-Access-Client-Secret": "sec",
        "CF-Access-Jwt-Assertion": "jwt",
      },
    }));
    expect(response).toBe(reply);
    expect(seen[0].headers.get("X-AF-User")).toBe("user-abc");
    expect(seen[0].headers.get("X-AF-User-Label")).toBe("alice@example.com");
    expect(seen[0].headers.get("X-AF-Surface")).toBe("hermes");
    expect(seen[0].headers.get("X-AF-Admin")).toBeNull();
    expect(seen[0].headers.get("X-Sandbox-Key")).toBeNull();
    expect(seen[0].headers.get("Cf-Container-Target-Port")).toBeNull();
    expect(seen[0].headers.get("Authorization")).toBeNull();
    expect(seen[0].headers.get("Cookie")).toBeNull();
    expect(seen[0].headers.get("CF-Access-Client-Id")).toBeNull();
    expect(seen[0].headers.get("CF-Access-Client-Secret")).toBeNull();
    expect(seen[0].headers.get("CF-Access-Jwt-Assertion")).toBeNull();
    expect(await seen[0].text()).toBe('{"model":"gpt-4o"}');
  });

  it("rejects non-/v1/ paths with 403 (LOW-09)", async () => {
    const seen: Request[] = [];
    const binding = { fetch: async (request: Request) => (seen.push(request), new Response("bad")) };
    for (const path of ["/admin", "/admin/users", "/v1", "/health"]) {
      const res = await aiProxyGateway("user-abc", binding).fetch(new Request(`http://ai.internal${path}`));
      expect(res.status).toBe(403);
    }
    expect(seen).toHaveLength(0);
  });

  it("refuses when AI_PROXY is unbound or identity is missing", async () => {
    expect((await aiProxyGateway("user-abc").fetch(new Request("http://ai.internal/v1/models"))).status).toBe(503);
    expect((await aiProxyGateway(undefined, { fetch: async () => new Response() }).fetch(new Request("http://ai.internal/v1/models"))).status).toBe(500);
  });
});

describe("sandboxKeyFor (LOW-10)", () => {
  it("stays backwards-compatible for safe subs <= 61 chars", () => {
    expect(sandboxKeyFor("User-1")).toBe("af-user-1");
    expect(sandboxKeyFor("550e8400-e29b-41d4-a716-446655440000")).toBe("af-550e8400-e29b-41d4-a716-446655440000");
    expect(sandboxKeyFor("svc_e2e-bot")).toBe("af-svc_e2e-bot");
  });

  it("hashes special-char and >61-char subs without collisions", () => {
    const a = sandboxKeyFor("auth0|user:1");
    const b = sandboxKeyFor("auth0-user:1");
    expect(a).toMatch(/^afh-[0-9a-f]{32}$/);
    expect(b).toMatch(/^afh-[0-9a-f]{32}$/);
    expect(a).not.toBe(b);

    const prefix = "a".repeat(62);
    expect(sandboxKeyFor(`${prefix}-1`)).not.toBe(sandboxKeyFor(`${prefix}-2`));
    expect(sandboxKeyFor(`${prefix}-1`).length).toBeLessThanOrEqual(64);
    expect(() => sandboxKeyFor("")).toThrow();
  });
});
