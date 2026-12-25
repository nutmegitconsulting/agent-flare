import { describe, expect, it, vi } from "vitest";

const kanbanCalls: Array<{ name: string; pathWithQuery: string; init: { method: string; headers: Record<string, string>; body?: ArrayBuffer | null } }> = [];
let kanbanReply: () => Response = () => Response.json({ ok: true });

vi.mock("cloudflare:workers", () => ({
  WorkerEntrypoint: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

vi.mock("@cloudflare/sandbox", () => ({
  getSandbox: (_ns: unknown, name: string) => ({
    kanbanFetch: async (pathWithQuery: string, init: { method: string; headers: Record<string, string>; body?: ArrayBuffer | null }) => {
      kanbanCalls.push({ name, pathWithQuery, init });
      return kanbanReply();
    },
  }),
}));

const {
  SandboxGateway,
  AiProxyGateway,
  KanbanGateway,
  mintWebappS2sToken,
  normalizeKanbanPath,
  sandboxKeyFor,
} = await import("../../src/gateway");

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
    expect(seen[0].headers.get("X-Sandbox-User-Sub")).toBe("User-123");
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

describe("KanbanGateway", () => {
  const MASTER_KEY = "0123456789abcdef0123456789abcdef";
  const makeKanbanGateway = () => {
    const Gateway = KanbanGateway as unknown as new (ctx: unknown, env: unknown) => {
      fetch(request: Request): Promise<Response>;
    };
    return new Gateway({}, { Sandbox: {}, MASTER_KEY, SLEEP_AFTER: "1h" });
  };

  it("validates strictly /api/plugins/kanban/* paths and rejects traversal", () => {
    expect(normalizeKanbanPath("/api/plugins/kanban/board")).toBe("/api/plugins/kanban/board");
    expect(normalizeKanbanPath("/api/plugins/kanban/tasks/abc-123/comments")).toBe(
      "/api/plugins/kanban/tasks/abc-123/comments",
    );
    expect(normalizeKanbanPath("/api/plugins/kanban/")).toBeNull();
    expect(normalizeKanbanPath("/api/plugins/kanban")).toBeNull();
    expect(normalizeKanbanPath("/api/env")).toBeNull();
    expect(normalizeKanbanPath("/api/host-terminal")).toBeNull();
    expect(normalizeKanbanPath("/api/config")).toBeNull();
    expect(normalizeKanbanPath("/api/fs")).toBeNull();
    expect(normalizeKanbanPath("/api/plugins/kanban/../env")).toBeNull();
    expect(normalizeKanbanPath("/api/plugins/kanban/%2e%2e/env")).toBeNull();
    expect(normalizeKanbanPath("/api/plugins/kanban/a%2fb")).toBeNull();
    expect(normalizeKanbanPath("/api/plugins/kanban/a\\b")).toBeNull();
    expect(normalizeKanbanPath("/api/plugins/kanban//board")).toBeNull();
  });

  it("mints a valid s2s HMAC token verifiable by CloudflareAccessProvider", async () => {
    const tok = await mintWebappS2sToken(MASTER_KEY, "User-1", 60);
    const [body, sig] = tok.split(".");
    expect(body).toBeTruthy();
    expect(sig).toBeTruthy();
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    expect(claims.k).toBe("s2s");
    expect(claims.sub).toBe("User-1");
    expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(typeof claims.n).toBe("string");
  });

  it("rejects forbidden paths, missing identity, and websocket upgrades", async () => {
    kanbanCalls.length = 0;
    const gw = makeKanbanGateway();

    const noId = await gw.fetch(new Request("https://hermes-kanban.dev/api/plugins/kanban/board"));
    expect(noId.status).toBe(500);

    for (const p of ["/api/env", "/api/host-terminal", "/api/config", "/api/plugins/kanban/%2e%2e/env"]) {
      const res = await gw.fetch(
        new Request(`https://hermes-kanban.dev${p}`, { headers: { "X-AF-User-Sub": "User-1" } }),
      );
      expect(res.status).toBe(403);
    }

    const ws = await gw.fetch(
      new Request("https://hermes-kanban.dev/api/plugins/kanban/events", {
        headers: { "X-AF-User-Sub": "User-1", Upgrade: "websocket" },
      }),
    );
    expect(ws.status).toBe(403);
    expect(kanbanCalls).toHaveLength(0);
  });

  it("strips untrusted headers, injects s2s bearer auth, forwards body, and returns 503 asleep verbatim", async () => {
    kanbanCalls.length = 0;
    kanbanReply = () => Response.json({ error: "go wake the sandbox" }, { status: 503 });
    const gw = makeKanbanGateway();

    const res = await gw.fetch(
      new Request("https://hermes-kanban.dev/api/plugins/kanban/tasks?board=main", {
        method: "POST",
        headers: {
          "X-AF-User-Sub": "User-1",
          "X-Sandbox-Key": "spoof",
          "CF-Access-Jwt-Assertion": "bad",
          Authorization: "Bearer spoof",
          Cookie: "sid=spoof",
          Origin: "https://evil.test",
          "Sec-Fetch-Site": "cross-site",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "Test" }),
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "go wake the sandbox" });
    expect(kanbanCalls).toHaveLength(1);
    const call = kanbanCalls[0];
    expect(call.name).toBe("user-1");
    expect(call.pathWithQuery).toBe("/api/plugins/kanban/tasks?board=main");
    expect(call.init.method).toBe("POST");
    expect(call.init.headers.authorization).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(call.init.headers["x-af-user-sub"]).toBeUndefined();
    expect(call.init.headers["x-sandbox-key"]).toBeUndefined();
    expect(call.init.headers["cf-access-jwt-assertion"]).toBeUndefined();
    expect(call.init.headers.cookie).toBeUndefined();
    expect(call.init.headers.origin).toBeUndefined();
    expect(call.init.headers["sec-fetch-site"]).toBeUndefined();
    expect(call.init.headers["x-forwarded-proto"]).toBe("https");
    expect(new TextDecoder().decode(call.init.body!)).toBe('{"title":"Test"}');
  });
});
