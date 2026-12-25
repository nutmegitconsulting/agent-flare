import { beforeAll, describe, expect, it, vi } from "vitest";

import { injectCodeWatchdog } from "../../src/code-watchdog";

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
        headers: { "Cf-Access-Jwt-Assertion": token, Origin: "https://agents.example.com" },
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
        headers: { "Cf-Access-Jwt-Assertion": token, Origin: "https://agents.example.com" },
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

  it("strips cf-access-*, x-sandbox-*, x-af-*, cf-container-target-port, authorization, and cookie in forwardAiAdmin (LOW-01)", async () => {
    const seen: Request[] = [];
    const aiProxyFetch = async (req: Request) => {
      seen.push(req);
      return new Response("ok");
    };
    const res = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai/config", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          "Cf-Access-Client-Id": "id",
          "Cf-Access-Client-Secret": "secret",
          "X-Sandbox-Key": "spoof",
          "X-Sandbox-Surface": "code",
          "X-AF-User": "attacker",
          "X-AF-Admin": "0",
          "X-AF-Admin-Prefix": "/evil",
          "Cf-Container-Target-Port": "9999",
          Authorization: "Bearer leak",
          Cookie: "session=secret",
          Origin: "https://agents.example.com",
        },
        body: "x=1",
      }),
      makeEnv(undefined, aiProxyFetch, "alice@example.com") as never,
      {} as never,
    );
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    const h = seen[0].headers;
    expect(h.get("cf-access-jwt-assertion")).toBeNull();
    expect(h.get("cf-access-client-id")).toBeNull();
    expect(h.get("cf-access-client-secret")).toBeNull();
    expect(h.get("x-sandbox-key")).toBeNull();
    expect(h.get("x-sandbox-surface")).toBeNull();
    expect(h.get("x-af-user")).toBeNull();
    expect(h.get("cf-container-target-port")).toBeNull();
    expect(h.get("authorization")).toBeNull();
    expect(h.get("cookie")).toBeNull();
    expect(h.get("x-af-admin")).toBe("1");
    expect(h.get("x-af-admin-prefix")).toBe("/__af/admin/ai");
  });

  it("prefers CSP header nonce over HTML body and resists attribute spoofing (LOW-03)", async () => {
    const poisoned = '<!doctype html><html><head><meta name="x" content=\'<script nonce="spoof">\'>' +
      '<script nonce="realHeadNonce">window.a=1;</script></head>' +
      '<body><script nonce="bodyNonce">window.b=2;</script></body></html>';
    expect(
      injectCodeWatchdog(poisoned, "default-src 'self'; script-src 'self' 'nonce-headerNonce123+/='"),
    ).toContain('<script nonce="headerNonce123+/=" src="/__af/code/watchdog.js"></script>');
    expect(
      injectCodeWatchdog(poisoned, "default-src 'nonce-defaultNonce99'"),
    ).toContain('<script nonce="defaultNonce99" src="/__af/code/watchdog.js"></script>');
    expect(
      injectCodeWatchdog('<html><head><title>x</title></head><body><script nonce="bodyOnly">1</script></body></html>', null),
    ).toContain('<script src="/__af/code/watchdog.js"></script>');

    const env = makeEnv(async () => new Response(poisoned, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "script-src 'nonce-cspWins42'",
      },
    }));
    const res = await worker.fetch(
      new Request("https://code.example.com/", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
      }),
      env as never,
      {} as never,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<script nonce="cspWins42" src="/__af/code/watchdog.js"></script>');
  });

  it("validates prefill email, reserved keys, prototype keys, and value length (MEDIUM-14)", async () => {
    const kvStore = new Map<string, string>();
    const env = {
      ...makeEnv(undefined, undefined, "alice@example.com"),
      CREDENTIALS_KV: {
        put: async (k: string, v: string) => { kvStore.set(k, v); },
        get: async (k: string) => kvStore.get(k) ?? null,
      },
    };
    const putPrefill = (email: string, body: string) => worker.fetch(
      new Request(`https://agents.example.com/__af/admin/prefill/${email}`, {
        method: "PUT",
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          "content-type": "application/json",
          Origin: "https://agents.example.com",
        },
        body,
      }),
      env as never,
      {} as never,
    );

    expect((await putPrefill("not-an-email", JSON.stringify({ OPENAI_API_KEY: "ok" }))).status).toBe(400);
    expect((await putPrefill("bob@example.com", JSON.stringify(["not", "object"]))).status).toBe(400);
    expect((await putPrefill("bob@example.com", JSON.stringify({ PATH: "/evil" }))).status).toBe(400);
    expect((await putPrefill("bob@example.com", JSON.stringify({ LD_PRELOAD: "/evil.so" }))).status).toBe(400);
    expect((await putPrefill("bob@example.com", JSON.stringify({ HERMES_FOO: "1" }))).status).toBe(400);
    expect((await putPrefill("bob@example.com", JSON.stringify({ MASTER_KEY: "x" }))).status).toBe(400);
    expect((await putPrefill("bob@example.com", '{"__proto__":"x"}')).status).toBe(400);
    expect((await putPrefill("bob@example.com", JSON.stringify({ OPENAI_API_KEY: "a".repeat(4097) }))).status).toBe(400);
    expect((await putPrefill("bob@example.com", JSON.stringify({ OPENAI_API_KEY: "a\nb" }))).status).toBe(400);

    const ok = await putPrefill("bob@example.com", JSON.stringify({
      OPENAI_API_KEY: "sk-test",
      ANTHROPIC_API_KEY: "sk-ant",
      CF_KEY: "cf",
      CLOUDFLARE_API_TOKEN: "tok",
    }));
    expect(ok.status).toBe(200);
    expect(kvStore.size).toBe(1);
  });

  it("blocks cross-site and bare admin POST requests with CSRF middleware (MEDIUM-04 / HIGH-15)", async () => {
    const aiProxyFetch = async () => new Response("ok");
    const env = makeEnv(undefined, aiProxyFetch, "alice@example.com");

    const bare = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai/base", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": token },
        body: "gateway_id=gw1",
      }),
      env as never,
      {} as never,
    );
    expect(bare.status).toBe(403);

    const crossSite = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai/base", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          Origin: "https://evil.example.com",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: "gateway_id=gw1",
      }),
      env as never,
      {} as never,
    );
    expect(crossSite.status).toBe(403);

    const sameOrigin = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai/base", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          Origin: "https://agents.example.com",
        },
        body: "gateway_id=gw1",
      }),
      env as never,
      {} as never,
    );
    expect(sameOrigin.status).toBe(200);
  });

  it("rewrites /proxy/<port>/ HTML/CSS/Location/CSP, blocks port 3000, skips watchdog, and keeps zero wildcard routes", async () => {
    const seenReqs: Request[] = [];
    const env = makeEnv(async (req) => {
      seenReqs.push(req);
      const p = new URL(req.url).pathname;
      if (p === "/proxy/40575/app.css") {
        return new Response("body{background:url(/bg.png)}", {
          status: 200,
          headers: { "content-type": "text/css; charset=utf-8" },
        });
      }
      if (p === "/proxy/40575/redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "/auth?ok=1" },
        });
      }
      if (p.startsWith("/proxy/40575/")) {
        return new Response(
          '<html><head><link rel="stylesheet" href="/jetbox.css"></head><body><script src="/main.js"></script></body></html>',
          {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-length": "100",
              "content-security-policy": "frame-ancestors 'self' http://localhost:*; report-uri https://example.com, img-src 'self'",
            },
          },
        );
      }
      return new Response("<html><head></head><body>ok</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    });

    const docRes = await worker.fetch(
      new Request("https://code.example.com/?folder=/workspace", {
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          Accept: "text/html",
          "Sec-Fetch-Mode": "navigate",
          Cookie: "CF_Authorization=abc; keep=1",
        },
      }),
      env as never,
      {} as never,
    );
    expect(docRes.status).toBe(200);
    expect(docRes.headers.get("set-cookie")).toBeNull();
    expect(await docRes.text()).toContain("/__af/code/watchdog.js");
    expect(seenReqs[0].headers.get("cookie")).toBe("keep=1");
    expect(seenReqs[0].headers.get("X-Sandbox-User-Email")).toBe("alice@example.com");
    expect(seenReqs[0].headers.get("X-Sandbox-Code-Hostname")).toBe("code.example.com");

    const blockedRes = await worker.fetch(
      new Request("https://code.example.com/proxy/3000/", {
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          Accept: "text/html",
          "Sec-Fetch-Mode": "navigate",
        },
      }),
      env as never,
      {} as never,
    );
    expect(blockedRes.status).toBe(400);

    const proxyRes = await worker.fetch(
      new Request("https://code.example.com/proxy/40575/?extensionView=true", {
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          Accept: "text/html",
          "Sec-Fetch-Mode": "navigate",
        },
      }),
      env as never,
      {} as never,
    );
    expect(proxyRes.status).toBe(200);
    expect(proxyRes.headers.get("content-length")).toBeNull();
    expect(proxyRes.headers.get("content-security-policy")).toContain("https://code.example.com");
    const proxyHtml = await proxyRes.text();
    expect(proxyHtml).not.toContain("/__af/code/watchdog.js");
    expect(proxyHtml).toContain("window.__afProxyShim");
    expect(proxyHtml).toContain('href="/proxy/40575/jetbox.css"');
    expect(proxyHtml).toContain('src="/proxy/40575/main.js"');
    const proxyFwd = seenReqs[seenReqs.length - 1];
    expect(proxyFwd.headers.get("X-Sandbox-May-Start")).toBe("0");

    const cssRes = await worker.fetch(
      new Request("https://code.example.com/proxy/40575/app.css", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(cssRes.status).toBe(200);
    expect(await cssRes.text()).toContain("url(/proxy/40575/bg.png)");

    const redirRes = await worker.fetch(
      new Request("https://code.example.com/proxy/40575/redirect", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(redirRes.status).toBe(302);
    expect(redirRes.headers.get("location")).toBe("/proxy/40575/auth?ok=1");

    const webviewRes = await worker.fetch(
      new Request("https://code.example.com/stable-abc/static/out/vs/workbench/contrib/webview/browser/pre/fake.html", {
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          Accept: "text/html",
          "Sec-Fetch-Mode": "navigate",
        },
      }),
      env as never,
      {} as never,
    );
    expect(webviewRes.status).toBe(200);
    expect(await webviewRes.text()).not.toContain("/__af/code/watchdog.js");
  });

  it("forwards X-AF-Sync-Available: 1 to AI proxy admin and handles sync-from-agent-flare", async () => {
    const seenPaths: string[] = [];
    let sawSyncHeader = "";
    const env = {
      ...makeEnv(
        undefined,
        async (req) => {
          const p = new URL(req.url).pathname;
          seenPaths.push(p);
          sawSyncHeader = req.headers.get("X-AF-Sync-Available") ?? "";
          if (p === "/admin/sync-teams") {
            return new Response(
              JSON.stringify({
                ok: true,
                created_teams: 0,
                existing_teams: 0,
                total_teams: 0,
                synced_users: 0,
                synced_domains: 0,
                default_team: null,
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response("teams-html", { status: 200 });
        },
        "alice@example.com",
      ),
      BACKUP_BUCKET: {
        get: async () => null,
        put: async () => {},
        list: async () => ({ delimitedPrefixes: [], objects: [], truncated: false }),
      },
    };

    const getRes = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai/teams", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(getRes.status).toBe(200);
    expect(sawSyncHeader).toBe("1");

    const syncRes = await worker.fetch(
      new Request("https://agents.example.com/__af/admin/ai/sync-from-agent-flare", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": token, Origin: "https://agents.example.com" },
      }),
      env as never,
      {} as never,
    );
    expect(syncRes.status).toBe(303);
    expect(syncRes.headers.get("location")).toBe("/__af/admin/ai/teams?synced=1");
    expect(seenPaths).toContain("/admin/sync-teams");
  });

  it("denies /__af/agy/* and /agy-hub/* by default while keeping /__af/code/* and /__af/agy/access working", async () => {
    const seen: Request[] = [];
    const env = {
      ...makeEnv(async (req) => {
        seen.push(req);
        return Response.json({ ok: true });
      }),
      AF_HOSTNAME: "agents.example.com",
      BACKUP_BUCKET: { get: async () => null },
    };

    const accessRes = await worker.fetch(
      new Request("https://agents.example.com/__af/agy/access", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(accessRes.status).toBe(200);
    expect(accessRes.headers.get("cache-control")).toBe("no-store");
    expect(await accessRes.json()).toEqual({ allowed: false, source: "none", role: null });

    for (const [method, path] of [
      ["GET", "/__af/agy/status"],
      ["POST", "/__af/agy/wake"],
      ["POST", "/__af/agy/activity"],
      ["GET", "/__af/agy/lease"],
      ["POST", "/__af/agy/lease"],
      ["POST", "/__af/agy/stop"],
      ["GET", "/agy-hub"],
      ["GET", "/agy-hub/"],
      ["GET", "/agy-hub/ws"],
    ] as const) {
      const headers: Record<string, string> = { "Cf-Access-Jwt-Assertion": token };
      if (method === "POST") headers.Origin = "https://agents.example.com";
      if (path === "/agy-hub/ws") {
        headers.Upgrade = "websocket";
        headers.Origin = "https://agents.example.com";
      }
      const res = await worker.fetch(
        new Request(`https://agents.example.com${path}`, { method, headers }),
        env as never,
        {} as never,
      );
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(seen).toHaveLength(0);

    // Unified chip routes via /__af/code/* still work for non-Antigravity users
    const codeStatusRes = await worker.fetch(
      new Request("https://agents.example.com/__af/code/status", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(codeStatusRes.status).toBe(200);
    expect(codeStatusRes.headers.get("cache-control")).toBe("no-store");

    // CODE_HOSTNAME document load stamps X-Sandbox-Antigravity-Allowed: 0; non-document omits it
    await worker.fetch(
      new Request("https://code.example.com/", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
      }),
      env as never,
      {} as never,
    );
    expect(seen[seen.length - 1].headers.get("X-Sandbox-Antigravity-Allowed")).toBe("0");

    await worker.fetch(
      new Request("https://code.example.com/static/app.js", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(seen[seen.length - 1].headers.get("X-Sandbox-Antigravity-Allowed")).toBeNull();
  });

  it("handles /__af/agy/* control routes with no-store wake and X-Sandbox-User-Sub when enabled", async () => {
    agentSandboxCalls.length = 0;
    const seen: Request[] = [];
    const env = {
      ...makeEnv(async (req) => {
        seen.push(req);
        const p = new URL(req.url).pathname;
        if (p === "/agy/wake") {
          return Response.json(
            { ok: true, hub_running: true, hubUrl: "/agy-hub/#t=secret" },
            { headers: { "cache-control": "public, max-age=3600" } },
          );
        }
        return Response.json({ ok: true, path: p });
      }),
      BACKUP_BUCKET: {
        get: async (key: string) =>
          key === "config/antigravity-access.json"
            ? { json: async () => ({ roles: [], users: ["alice@example.com"] }) }
            : null,
      },
    };

    const accessRes = await worker.fetch(
      new Request("https://agents.example.com/__af/agy/access", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(accessRes.status).toBe(200);
    expect(await accessRes.json()).toEqual({ allowed: true, source: "user", role: null });

    const statusRes = await worker.fetch(
      new Request("https://agents.example.com/__af/agy/status", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("cache-control")).toBe("no-store");
    expect(seen[0].headers.get("X-Sandbox-User-Sub")).toBe("User-1");
    expect(agentSandboxCalls).toHaveLength(0);

    const wakeRes = await worker.fetch(
      new Request("https://agents.example.com/__af/agy/wake", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": token, Origin: "https://agents.example.com" },
      }),
      env as never,
      {} as never,
    );
    expect(wakeRes.status).toBe(200);
    expect(wakeRes.headers.get("cache-control")).toBe("no-store");
    expect(await wakeRes.json()).toEqual({ ok: true, hub_running: true, hubUrl: "/agy-hub/#t=secret" });
    expect(new URL(seen[1].url).pathname).toBe("/agy/wake");

    const actRes = await worker.fetch(
      new Request("https://agents.example.com/__af/agy/activity", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": token, Origin: "https://agents.example.com" },
        body: JSON.stringify({ at: Date.now() }),
      }),
      env as never,
      {} as never,
    );
    expect(actRes.status).toBe(200);
    expect(new URL(seen[2].url).pathname).toBe("/agy/activity");

    // CODE_HOSTNAME document load stamps X-Sandbox-Antigravity-Allowed: 1 when allowed
    await worker.fetch(
      new Request("https://code.example.com/", {
        headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
      }),
      env as never,
      {} as never,
    );
    expect(seen[seen.length - 1].headers.get("X-Sandbox-Antigravity-Allowed")).toBe("1");
  });

  it("proxies /agy-hub/* with CSRF, WS Origin check, X-Frame-Options strip, CSP rewrite, and CODE_HOSTNAME isolation when enabled by role", async () => {
    agentSandboxCalls.length = 0;
    const seen: Request[] = [];
    const env = {
      ...makeEnv(async (req) => {
        seen.push(req);
        const p = new URL(req.url).pathname;
        if (p === "/style.css") {
          return new Response("body{background:url(/bg.png)}", {
            headers: { "content-type": "text/css" },
          });
        }
        return new Response(
          '<!doctype html><html><head></head><body><script src="/main.js"></script></body></html>',
          {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "x-frame-options": "DENY",
              "content-security-policy": "frame-ancestors 'none'; img-src 'self'",
            },
          },
        );
      }),
      AF_HOSTNAME: "agents.example.com",
      BACKUP_BUCKET: {
        get: async (key: string) => {
          if (key === "config/antigravity-access.json") {
            return { json: async () => ({ roles: ["eng"], users: [] }) };
          }
          if (key === "config/assignments.json") {
            return { json: async () => ({ users: { "alice@example.com": "eng" } }) };
          }
          return null;
        },
      },
    };

    // Redirect bare /agy-hub -> /agy-hub/
    const redir = await worker.fetch(
      new Request("https://agents.example.com/agy-hub", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(redir.status).toBe(302);
    expect(redir.headers.get("location")).toBe("/agy-hub/");

    // Reject on CODE_HOSTNAME
    const codeHostRes = await worker.fetch(
      new Request("https://code.example.com/agy-hub/", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(codeHostRes.status).toBe(404);

    // Reject cross-origin WS upgrade
    const badWs = await worker.fetch(
      new Request("https://agents.example.com/agy-hub/ws", {
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          Upgrade: "websocket",
          Origin: "https://evil.example.com",
        },
      }),
      env as never,
      {} as never,
    );
    expect(badWs.status).toBe(403);

    // Reject cross-origin POST (CSRF)
    const badPost = await worker.fetch(
      new Request("https://agents.example.com/agy-hub/rpc", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          Origin: "https://evil.example.com",
        },
      }),
      env as never,
      {} as never,
    );
    expect(badPost.status).toBe(403);

    // Valid HTML request
    const htmlRes = await worker.fetch(
      new Request("https://agents.example.com/agy-hub/", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("x-frame-options")).toBeNull();
    expect(htmlRes.headers.get("content-security-policy")).toBe(
      "frame-ancestors https://agents.example.com; img-src 'self'",
    );
    const html = await htmlRes.text();
    expect(html).toContain('src="/agy-hub/main.js"');
    expect(html).toContain("window.__afProxyShim");
    expect(html).toContain("history.replaceState");
    expect(seen[0].headers.get("X-Sandbox-Surface")).toBe("agy-hub");
    expect(seen[0].headers.get("X-Sandbox-May-Start")).toBe("0");
    expect(seen[0].headers.get("X-Sandbox-User-Sub")).toBe("User-1");
    expect(new URL(seen[0].url).pathname).toBe("/");
    expect(agentSandboxCalls).toHaveLength(0);

    // CSS rewrite
    const cssRes = await worker.fetch(
      new Request("https://agents.example.com/agy-hub/style.css", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env as never,
      {} as never,
    );
    expect(await cssRes.text()).toContain("url(/agy-hub/bg.png)");
  });
});
