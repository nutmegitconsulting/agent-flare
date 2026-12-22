import { beforeAll, describe, expect, it, vi } from "vitest";

const agentSandboxCalls: string[] = [];

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

vi.mock("../../src/test-settings", () => ({
  forbiddenTestSettings: () => [],
}));

vi.mock("@cloudflare/sandbox", () => ({
  Sandbox: class {},
  getSandbox: (_ns: unknown, name: string) => ({
    ensureReady: async () => {
      agentSandboxCalls.push(`ensureReady:${name}`);
      return { state: "ready" };
    },
    containerFetch: async () => {
      agentSandboxCalls.push(`containerFetch:${name}`);
      return new Response("hermes-ok");
    },
    wsConnect: async () => {
      agentSandboxCalls.push(`wsConnect:${name}`);
      return new Response("hermes-ws");
    },
    leaseStatus: async () => {
      agentSandboxCalls.push(`leaseStatus:${name}`);
      return { running: false, parked: true, lease: { reason: "parked" } };
    },
    listProfiles: async () => {
      agentSandboxCalls.push(`listProfiles:${name}`);
      return {
        ok: true,
        profiles: [
          { name: "work", sandbox_enabled: true, backend: "cloudflare_sandbox", cwd: "/workspace/work" },
        ],
      };
    },
    createProfile: async (profileName: string, cwd?: string) => {
      agentSandboxCalls.push(`createProfile:${name}:${profileName}:${cwd ?? ""}`);
      return { ok: true, profile: profileName, path: `/home/hermes/.hermes/profiles/${profileName}`, cwd: cwd ?? null };
    },
  }),
}));

const worker = (await import("../../src/index")).default;

const TEAM = "team.cloudflareaccess.com";
const AUD = "test-aud";
const b64 = (data: string | Uint8Array) => Buffer.from(data as never).toString("base64url");

let keys: CryptoKeyPair;
let jwks: string;
let token: string;

beforeAll(async () => {
  keys = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  jwks = JSON.stringify({ keys: [{ ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" }] });
  const header = b64(JSON.stringify({ alg: "RS256", kid: "k1" }));
  const claims = b64(JSON.stringify({
    iss: `https://${TEAM}`,
    aud: [AUD],
    sub: "User-1",
    email: "alice@example.com",
    exp: Math.floor(Date.now() / 1000) + 600,
  }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(`${header}.${claims}`));
  token = `${header}.${claims}.${b64(new Uint8Array(sig))}`;
});

function makeEnv(
  devSandboxFetch?: (req: Request) => Promise<Response>,
  aiProxyFetch?: (req: Request) => Promise<Response>,
  adminEmails = "",
) {
  return {
    Sandbox: {} as unknown,
    BACKUP_BUCKET: {} as unknown,
    CREDENTIALS_KV: {} as unknown,
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD_TAG: AUD,
    ADMIN_EMAILS: adminEmails,
    MASTER_KEY: "0123456789abcdef0123456789abcdef",
    ALLOW_TEST_JWKS: "1",
    TEST_JWKS: jwks,
    CODE_HOSTNAME: "code.example.com",
    DEV_SANDBOX: devSandboxFetch ? { fetch: devSandboxFetch } : undefined,
    AI_PROXY: aiProxyFetch ? { fetch: aiProxyFetch } : undefined,
  };
}

describe("Dual-subdomain routing & /__af/code/* routes", () => {
  it("routes main hostname to AgentSandbox without calling DEV_SANDBOX", async () => {
    agentSandboxCalls.length = 0;
    const devCalls: Request[] = [];
    const env = makeEnv(async (req) => {
      devCalls.push(req);
      return new Response("code-ok");
    });

    const res = await worker.fetch(
      new Request("https://agents.example.com/", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/html" },
      }),
      env as never,
      {} as never,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hermes-ok");
    expect(agentSandboxCalls).toContain("ensureReady:user-1");
    expect(devCalls).toHaveLength(0);
  });

  it("routes CODE_HOSTNAME to DEV_SANDBOX without touching AgentSandbox and stamps headers", async () => {
    agentSandboxCalls.length = 0;
    const devCalls: Request[] = [];
    const env = makeEnv(async (req) => {
      devCalls.push(req);
      return new Response("vscode-ok");
    });

    const res = await worker.fetch(
      new Request("https://code.example.com/workspace", {
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          Accept: "text/html",
          "Sec-Fetch-Mode": "navigate",
          Cookie: "CF_Authorization=secret; theme=dark",
          "X-Sandbox-Key": "attacker",
          "X-Sandbox-Surface": "hermes",
        },
      }),
      env as never,
      {} as never,
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("vscode-ok");
    expect(agentSandboxCalls).toHaveLength(0);
    expect(devCalls).toHaveLength(1);
    expect(devCalls[0].headers.get("X-Sandbox-Key")).toBe("af-user-1");
    expect(devCalls[0].headers.get("X-Sandbox-Surface")).toBe("code");
    expect(devCalls[0].headers.get("X-Sandbox-May-Start")).toBe("1");
    expect(devCalls[0].headers.get("Cf-Access-Jwt-Assertion")).toBeNull();
    expect(devCalls[0].headers.get("Cookie")).toBe("theme=dark");
  });

  it("renders codeParkedPage and codeStartingPage on 503 document loads", async () => {
    const parkedEnv = makeEnv(async () => Response.json({ state: "parked" }, { status: 503 }));
    const parkedRes = await worker.fetch(
      new Request("https://code.example.com/", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/html" },
      }),
      parkedEnv as never,
      {} as never,
    );
    expect(parkedRes.status).toBe(503);
    expect(await parkedRes.text()).toContain('action="/__af/code/wake"');

    const startingEnv = makeEnv(async () => Response.json({ state: "asleep", step: "booting" }, { status: 503 }));
    const startingRes = await worker.fetch(
      new Request("https://code.example.com/", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/html" },
      }),
      startingEnv as never,
      {} as never,
    );
    expect(startingRes.status).toBe(503);
    expect(await startingRes.text()).toContain("Starting VS Code");
  });

  it("sets X-Sandbox-May-Start: 0 on non-document requests to CODE_HOSTNAME", async () => {
    const devCalls: Request[] = [];
    const env = makeEnv(async (req) => {
      devCalls.push(req);
      return Response.json({ state: "parked" }, { status: 503 });
    });

    const res = await worker.fetch(
      new Request("https://code.example.com/api/ping", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "application/json" },
      }),
      env as never,
      {} as never,
    );
    expect(res.status).toBe(503);
    expect(devCalls[0].headers.get("X-Sandbox-May-Start")).toBe("0");
  });

  it("forwards /__af/code/* routes to DEV_SANDBOX with verified X-Sandbox-Key", async () => {
    const seen: { url: string; method: string; key: string | null }[] = [];
    const env = makeEnv(async (req) => {
      seen.push({ url: req.url, method: req.method, key: req.headers.get("X-Sandbox-Key") });
      return Response.json({ ok: true });
    });

    for (const [method, path] of [
      ["GET", "/__af/code/status"],
      ["POST", "/__af/code/wake"],
      ["POST", "/__af/code/stop"],
      ["GET", "/__af/code/lease"],
      ["POST", "/__af/code/lease"],
      ["POST", "/__af/code/activity"],
    ] as const) {
      const res = await worker.fetch(
        new Request(`https://code.example.com${path}`, {
          method,
          headers: { "Cf-Access-Jwt-Assertion": token, "X-Sandbox-Key": "spoofed" },
        }),
        env as never,
        {} as never,
      );
      expect(res.status).toBe(200);
    }

    expect(seen.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual([
      "GET /status",
      "POST /code/wake",
      "POST /code/stop",
      "GET /code/lease",
      "POST /code/lease",
      "POST /code/activity",
    ]);
    expect(seen.every((s) => s.key === "af-user-1")).toBe(true);
  });

  it("forwards POST bodies on /__af/code/* without disturbing the request stream", async () => {
    const bodies: { path: string; body: string }[] = [];
    const env = makeEnv(async (req) => {
      bodies.push({ path: new URL(req.url).pathname, body: await req.text() });
      return Response.json({ ok: true });
    });

    const wakeRes = await worker.fetch(
      new Request("https://code.example.com/__af/code/wake", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "text/html",
        },
        body: "",
      }),
      env as never,
      {} as never,
    );
    expect(wakeRes.status).toBe(303);
    expect(wakeRes.headers.get("location")).toBe("/");

    const leaseRes = await worker.fetch(
      new Request("https://code.example.com/__af/code/lease", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ hours: 2 }),
      }),
      env as never,
      {} as never,
    );
    expect(leaseRes.status).toBe(200);
    expect(bodies).toEqual([
      { path: "/code/wake", body: "" },
      { path: "/code/lease", body: JSON.stringify({ hours: 2 }) },
    ]);
  });

  it("serves GET /__af/launch and read-only GET /__af/launcher/status", async () => {
    agentSandboxCalls.length = 0;
    const env = makeEnv(async () => Response.json({ code_running: false, parked: true }));

    const launchRes = await worker.fetch(
      new Request("https://agents.example.com/__af/launch", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(launchRes.status).toBe(200);
    const html = await launchRes.text();
    expect(html).toContain("alice@example.com");
    expect(html).toContain("https://code.example.com/");

    const statusRes = await worker.fetch(
      new Request("https://agents.example.com/__af/launcher/status", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(statusRes.status).toBe(200);
    const data = await statusRes.json<{ email: string; hermes: { parked: boolean }; code: { parked: boolean } }>();
    expect(data.email).toBe("alice@example.com");
    expect(data.hermes.parked).toBe(true);
    expect(data.code.parked).toBe(true);
    expect(agentSandboxCalls).toEqual(["leaseStatus:user-1"]);
  });

  it("provisions profiles via POST /__af/profiles", async () => {
    agentSandboxCalls.length = 0;
    const env = makeEnv();

    const bad = await worker.fetch(
      new Request("https://agents.example.com/__af/profiles", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": token, "content-type": "application/json" },
        body: JSON.stringify({}),
      }),
      env as never,
      {} as never,
    );
    expect(bad.status).toBe(400);

    const ok = await worker.fetch(
      new Request("https://agents.example.com/__af/profiles", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": token, "content-type": "application/json" },
        body: JSON.stringify({ name: "work", cwd: "/workspace/repo" }),
      }),
      env as never,
      {} as never,
    );
    expect(ok.status).toBe(200);
    const body = await ok.json<{ ok: boolean; profile: string }>();
    expect(body.ok).toBe(true);
    expect(body.profile).toBe("work");
    expect(agentSandboxCalls).toEqual(["createProfile:user-1:work:/workspace/repo"]);
  });

  it("gates /__af/admin/ai/* behind ADMIN_EMAILS and forwards with verified admin headers", async () => {
    const seen: Request[] = [];
    const aiProxyFetch = async (req: Request) => {
      seen.push(req);
      return new Response("ai-admin-ok");
    };

    const nonAdmin = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      makeEnv(undefined, aiProxyFetch, "other@example.com") as never,
      {} as never,
    );
    expect(nonAdmin.status).toBe(403);
    expect(seen).toHaveLength(0);

    const adminEnv = makeEnv(undefined, aiProxyFetch, "alice@example.com");
    const r1 = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai", {
        headers: { "Cf-Access-Jwt-Assertion": token, Cookie: "CF_Authorization=abc", Authorization: "Bearer x" },
      }),
      adminEnv as never,
      {} as never,
    );
    expect(r1.status).toBe(200);
    expect(await r1.text()).toBe("ai-admin-ok");

    const r2 = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai/users?edit=1", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": token },
        body: "user=u1",
      }),
      adminEnv as never,
      {} as never,
    );
    expect(r2.status).toBe(200);

    expect(seen).toHaveLength(2);
    expect(new URL(seen[0].url).pathname).toBe("/admin");
    expect(seen[0].headers.get("X-AF-Admin")).toBe("1");
    expect(seen[0].headers.get("X-AF-Admin-Prefix")).toBe("/__af/admin/ai");
    expect(seen[0].headers.get("Cf-Access-Jwt-Assertion")).toBeNull();
    expect(seen[0].headers.get("Cookie")).toBeNull();
    expect(seen[0].headers.get("Authorization")).toBeNull();
    expect(new URL(seen[1].url).pathname).toBe("/admin/users");
    expect(new URL(seen[1].url).search).toBe("?edit=1");
  });

  it("lists profiles via GET /__af/profiles", async () => {
    const res = await worker.fetch(
      new Request("https://agents.example.com/__af/profiles", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      makeEnv() as never,
      {} as never,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      profiles: [
        { name: "work", sandbox_enabled: true, backend: "cloudflare_sandbox", cwd: "/workspace/work" },
      ],
    });
  });

  it("passes 303 redirects from AI_PROXY through with redirect: manual", async () => {
    const seen: Request[] = [];
    const aiProxyFetch = async (req: Request) => {
      seen.push(req);
      return new Response(null, {
        status: 303,
        headers: { location: "/__af/admin/ai/base?saved=1" },
      });
    };

    const res = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai/base", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": token },
        body: "gateway_id=gw1",
      }),
      makeEnv(undefined, aiProxyFetch, "alice@example.com") as never,
      {} as never,
    );
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/__af/admin/ai/base?saved=1");
    expect(seen).toHaveLength(1);
    expect(seen[0].redirect).toBe("manual");
  });

  it("serves /__af/code/watchdog.js with no-store JS headers", async () => {
    const res = await worker.fetch(
      new Request("https://code.example.com/__af/code/watchdog.js", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      makeEnv() as never,
      {} as never,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/javascript");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain("window.__afCodeWatchdog");
  });

  it("injects the watchdog script with preserved CSP nonce on CODE_HOSTNAME HTML loads only", async () => {
    const env = makeEnv(async (req) => {
      if (new URL(req.url).pathname === "/static/app.js") {
        return new Response("console.log('ok');", {
          status: 200,
          headers: { "content-type": "application/javascript", "content-length": "18" },
        });
      }
      return new Response(
        '<!doctype html><html><head><meta charset="utf-8"><script nonce="abc123">window.boot=1;</script></head><body>ok</body></html>',
        {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-length": "120",
            "content-encoding": "gzip",
          },
        },
      );
    });

    const htmlRes = await worker.fetch(
      new Request("https://code.example.com/?folder=/workspace", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
      }),
      env as never,
      {} as never,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-length")).toBeNull();
    expect(htmlRes.headers.get("content-encoding")).toBeNull();
    const html = await htmlRes.text();
    const watchdogIdx = html.indexOf('<script nonce="abc123" src="/__af/code/watchdog.js"></script>');
    const bootIdx = html.indexOf('window.boot=1;');
    expect(watchdogIdx).toBeGreaterThan(-1);
    expect(watchdogIdx).toBeLessThan(bootIdx);

    const jsRes = await worker.fetch(
      new Request("https://code.example.com/static/app.js", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "*/*" },
      }),
      env as never,
      {} as never,
    );
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-length")).toBe("18");
    expect(await jsRes.text()).toBe("console.log('ok');");
  });

  it("renders idle sleep reason on codeParkedPage for parked 503 document loads", async () => {
    const env = makeEnv(async () => Response.json({ state: "parked", reason: "idle" }, { status: 503 }));
    const res = await worker.fetch(
      new Request("https://code.example.com/", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/html" },
      }),
      env as never,
      {} as never,
    );
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("went to sleep after inactivity");
  });
});
