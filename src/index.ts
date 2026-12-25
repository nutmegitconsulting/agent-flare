/**
 * Agent Flare Worker: one hostname behind Cloudflare Access, one container per Access user.
 *
 *   Browser -> Access -> this Worker -> the caller's own sandbox -> Hermes webapp :9120
 *
 * /__af/*   Agent Flare's own routes
 * anything else  proxied to the caller's Hermes webapp, HTTP and WebSocket
 *
 * The container key comes only from a verified Access JWT, so no request parameter can reach
 * another user's container. Admin routes are the one exception, and they check ADMIN_EMAILS.
 */
import { getSandbox } from "@cloudflare/sandbox";
import { Hono } from "hono";
import { AccessError, verifyAccessJwt, type AccessIdentity } from "./access";
import { adminScreens, audit } from "./admin";
import { resolveAntigravityAccess } from "./antigravity-access";
import { syncTeamsToAiProxy } from "./ai-sync";
import {
  appendFrameAncestors,
  parseCodeProxyPath,
  rewriteProxyCss,
  rewriteProxyHtml,
  rewriteProxyLocation,
} from "./code-proxy-rewrite";
import { CODE_WATCHDOG_JS, injectCodeWatchdog } from "./code-watchdog";
import { validateEnvName } from "./credentials";
import { checkSameOriginCsrf } from "./csrf";
import type { Env } from "./env";
import { sandboxKeyFor } from "./gateway";
import { parseLeaseHours } from "./lease";
import { capacityPage, codeParkedPage, codeStartingPage, launcherPage, parkedPage, startingPage } from "./pages";
import { getIndex } from "./persistence";
import { AgentSandbox, HermesSandbox, WEBAPP_PORT, type ReadyState } from "./sandbox";
import { putSealed, prefillKey } from "./secrets";
import { forbiddenTestSettings } from "./test-settings";

export { AgentSandbox, HermesSandbox } from "./sandbox";
export { SandboxGateway, AiProxyGateway, KanbanGateway } from "./gateway";

type Vars = { identity: AccessIdentity; jwt: string };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

const DEFAULT_SNAPSHOT_INTERVAL_MINUTES = 10;

function sandboxFor(env: Env, sub: string) {
  return getSandbox(env.Sandbox as never, sub.toLowerCase(), {
    sleepAfter: env.SLEEP_AFTER || "1h",
  }) as unknown as DurableObjectStub<AgentSandbox> & AgentSandbox;
}

app.use("*", async (c, next) => {
  const forbidden = forbiddenTestSettings(c.env, new URL(c.req.url).hostname);
  if (forbidden.length) {
    console.error(`[config] refusing to serve: test settings are set: ${forbidden.join(", ")}`);
    return c.text("This deployment is misconfigured", 500);
  }
  const jwt = c.req.header("Cf-Access-Jwt-Assertion");
  if (!jwt) return c.text("Access token required", 401);
  try {
    const hostname = new URL(c.req.url).hostname;
    const identity = await verifyAccessJwt(jwt, {
      teamDomain: c.env.ACCESS_TEAM_DOMAIN,
      audience: c.env.ACCESS_AUD_TAG,
      jwksJson: c.env.ALLOW_TEST_JWKS === "1" ? c.env.TEST_JWKS : undefined,
      devServiceTokenId: c.env.DEV_SERVICE_TOKEN_ID,
      allowDevServiceToken: c.env.ALLOW_DEV_SERVICE_TOKEN === "1" || hostname === "localhost" || hostname === "127.0.0.1",
    });
    c.set("identity", identity);
    c.set("jwt", jwt);
  } catch (err) {
    if (err instanceof AccessError) {
      console.warn(`[access] rejected: ${err.message}`);
      return c.text("Invalid Access token", 403);
    }
    throw err;
  }
  await next();
});

// In-Worker same-origin CSRF check on all /__af/* mutating routes.
app.use("/__af/*", async (c, next) => {
  const csrfError = checkSameOriginCsrf(c.req.raw, { requireProof: false });
  if (csrfError) return c.text(`Forbidden: ${csrfError}`, 403);
  await next();
});

// ---------------------------------------------------------------------------
// The caller's own container
// ---------------------------------------------------------------------------

app.get("/__af/status", async (c) => {
  const { sub, email } = c.get("identity");
  const sandbox = sandboxFor(c.env, sub);
  const status = await sandbox.ensureReady(c.get("identity"), new URL(c.req.url).origin, c.get("jwt"));
  return c.json({ email, status });
});

app.post("/__af/snapshot", async (c) => {
  const result = await sandboxFor(c.env, c.get("identity").sub).snapshotNow();
  return c.json(result);
});

// The status chip. Reading this can't wake a container or count as activity.
app.get("/__af/lease", async (c) => {
  return c.json(await sandboxFor(c.env, c.get("identity").sub).leaseStatus(), 200, { "cache-control": "no-store" });
});

app.post("/__af/lease", async (c) => {
  const { hours } = await c.req.json<{ hours?: unknown }>().catch(() => ({ hours: undefined }));
  const leaseHours = parseLeaseHours(hours);
  if (!leaseHours) return c.json({ error: "hours must be 1 or 2" }, 400);
  const result = await sandboxFor(c.env, c.get("identity").sub).keepAwake(leaseHours);
  return c.json(result, "error" in result ? 409 : 200);
});

app.post("/__af/lease/stop", async (c) => {
  const result = await sandboxFor(c.env, c.get("identity").sub).stopByUser();
  return c.json(result, "error" in result ? 500 : 200);
});

// The chip reporting a tap, a keystroke, a page load, or an agent mid-turn. The only thing that holds off idle.
app.post("/__af/activity", async (c) => {
  const body = await c.req.json<{ busy?: boolean }>().catch(() => ({ busy: false }));
  await sandboxFor(c.env, c.get("identity").sub).noteUserAction(body.busy === true);
  return c.json({ ok: true });
});

app.post("/__af/wake", async (c) => {
  await sandboxFor(c.env, c.get("identity").sub).wake();
  return c.redirect("/", 303);
});

// Local tests only, like TEST_JWKS: moves the caller's own lease clock back.
app.post("/__af/test/age", async (c) => {
  if (c.env.ALLOW_TEST_JWKS !== "1") return c.text("Not found", 404);
  const { ms } = await c.req.json<{ ms: number }>();
  await sandboxFor(c.env, c.get("identity").sub).ageForTest(ms);
  return c.json({ ok: true });
});

app.post("/__af/stop", async (c) => {
  await sandboxFor(c.env, c.get("identity").sub).stopWithSnapshot();
  return c.json({ status: "stopped" });
});

app.get("/__af/profiles", async (c) => {
  const result = await sandboxFor(c.env, c.get("identity").sub).listProfiles();
  return c.json(result, result.ok ? 200 : 503);
});

app.post("/__af/profiles", async (c) => {
  const body = await c.req.json<{ name?: unknown; cwd?: unknown }>().catch(() => null);
  if (!body || typeof body.name !== "string") {
    return c.json({ ok: false, error: "name is required" }, 400);
  }
  if (body.cwd !== undefined && typeof body.cwd !== "string") {
    return c.json({ ok: false, error: "cwd must be a string" }, 400);
  }
  const result = await sandboxFor(c.env, c.get("identity").sub).createProfile(body.name, body.cwd);
  return c.json(result, result.ok ? 200 : 400);
});

// ---------------------------------------------------------------------------
// VS Code (DEV_SANDBOX) control & launcher routes (all under /__af/* WAF rule)
// ---------------------------------------------------------------------------

async function forwardDevSandbox(
  env: Env,
  identity: AccessIdentity,
  path: string,
  request: Request,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  if (!env.DEV_SANDBOX) {
    return Response.json({ error: "dev sandbox feature is off (no DEV_SANDBOX binding)" }, { status: 503 });
  }
  const proxied = forProxy(request);
  const headers = new Headers(proxied.headers);
  headers.delete("authorization");
  headers.delete("cf-access-client-id");
  headers.delete("cf-access-client-secret");
  headers.set("X-Sandbox-Key", sandboxKeyFor(identity.sub));
  headers.set("X-Sandbox-User-Sub", identity.sub);
  if (identity.email) {
    headers.set("X-Sandbox-User-Email", identity.email);
  }
  if (env.CODE_HOSTNAME) {
    headers.set("X-Sandbox-Code-Hostname", env.CODE_HOSTNAME);
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  const body = proxied.method === "GET" || proxied.method === "HEAD" ? undefined : await proxied.arrayBuffer();
  return env.DEV_SANDBOX.fetch(new Request(`https://dev-sandbox.internal${path}`, {
    method: request.method,
    headers,
    body,
  }));
}

app.get("/__af/code/status", async (c) => withNoStore(await forwardDevSandbox(c.env, c.get("identity"), "/status", c.req.raw)));
app.get("/__af/code/watchdog.js", () =>
  new Response(CODE_WATCHDOG_JS, {
    status: 200,
    headers: {
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "no-store",
    },
  }),
);

app.post("/__af/code/wake", async (c) => {
  const agyAccess = await resolveAntigravityAccess(c.env, c.get("identity"), c.get("jwt"));
  const res = await forwardDevSandbox(c.env, c.get("identity"), "/code/wake", c.req.raw, {
    "X-Sandbox-Antigravity-Allowed": agyAccess.allowed ? "1" : "0",
  });
  if ((c.req.header("accept") ?? "").includes("text/html") && res.ok) {
    return c.redirect("/", 303);
  }
  return res;
});

app.post("/__af/code/stop", (c) => forwardDevSandbox(c.env, c.get("identity"), "/code/stop", c.req.raw));
app.get("/__af/code/lease", async (c) => withNoStore(await forwardDevSandbox(c.env, c.get("identity"), "/code/lease", c.req.raw)));
app.post("/__af/code/lease", (c) => forwardDevSandbox(c.env, c.get("identity"), "/code/lease", c.req.raw));
app.post("/__af/code/activity", (c) => forwardDevSandbox(c.env, c.get("identity"), "/code/activity", c.req.raw));

// ---------------------------------------------------------------------------
// Antigravity Hub (agy --hub in DEV_SANDBOX) control routes
// ---------------------------------------------------------------------------

function withNoStore(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("cache-control", "no-store");
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function antigravityDeniedJson(): Response {
  return Response.json(
    {
      ok: false,
      allowed: false,
      error: "Google Antigravity access is not enabled for your account. Ask an admin to enable it.",
    },
    { status: 403, headers: { "cache-control": "no-store" } },
  );
}

app.get("/__af/agy/access", async (c) => {
  const access = await resolveAntigravityAccess(c.env, c.get("identity"), c.get("jwt"));
  return c.json(access, 200, { "cache-control": "no-store" });
});

app.get("/__af/agy/status", async (c) => {
  const access = await resolveAntigravityAccess(c.env, c.get("identity"), c.get("jwt"));
  if (!access.allowed) return antigravityDeniedJson();
  return withNoStore(await forwardDevSandbox(c.env, c.get("identity"), "/status", c.req.raw));
});
app.post("/__af/agy/wake", async (c) => {
  const access = await resolveAntigravityAccess(c.env, c.get("identity"), c.get("jwt"));
  if (!access.allowed) return antigravityDeniedJson();
  return withNoStore(await forwardDevSandbox(c.env, c.get("identity"), "/agy/wake", c.req.raw));
});
app.post("/__af/agy/activity", async (c) => {
  const access = await resolveAntigravityAccess(c.env, c.get("identity"), c.get("jwt"));
  if (!access.allowed) return antigravityDeniedJson();
  return forwardDevSandbox(c.env, c.get("identity"), "/agy/activity", c.req.raw);
});
app.get("/__af/agy/lease", async (c) => {
  const access = await resolveAntigravityAccess(c.env, c.get("identity"), c.get("jwt"));
  if (!access.allowed) return antigravityDeniedJson();
  return withNoStore(await forwardDevSandbox(c.env, c.get("identity"), "/code/lease", c.req.raw));
});
app.post("/__af/agy/lease", async (c) => {
  const access = await resolveAntigravityAccess(c.env, c.get("identity"), c.get("jwt"));
  if (!access.allowed) return antigravityDeniedJson();
  return forwardDevSandbox(c.env, c.get("identity"), "/code/lease", c.req.raw);
});
app.post("/__af/agy/stop", async (c) => {
  const access = await resolveAntigravityAccess(c.env, c.get("identity"), c.get("jwt"));
  if (!access.allowed) return antigravityDeniedJson();
  return forwardDevSandbox(c.env, c.get("identity"), "/code/stop", c.req.raw);
});

app.get("/__af/launch", (c) => {
  const url = new URL(c.req.url);
  const codeHost = c.env.CODE_HOSTNAME ?? "";
  const hermesHost = url.hostname === codeHost ? "" : url.host;
  return c.html(launcherPage(c.get("identity").email, hermesHost, codeHost));
});

app.get("/__af/launcher/status", async (c) => {
  const identity = c.get("identity");
  const [hermes, code] = await Promise.all([
    sandboxFor(c.env, identity.sub).leaseStatus().catch(() => null),
    c.env.DEV_SANDBOX
      ? forwardDevSandbox(c.env, identity, "/status", new Request("https://dev-sandbox.internal/status"))
          .then(async (r) => (r.ok ? await r.json() : { available: false, status: r.status }))
          .catch(() => ({ available: false }))
      : Promise.resolve({ available: false }),
  ]);
  return c.json({ email: identity.email, hermes, code }, 200, { "cache-control": "no-store" });
});

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------

const admin = new Hono<{ Bindings: Env; Variables: Vars }>();

admin.use("*", async (c, next) => {
  const admins = (c.env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!admins.includes(c.get("identity").email)) return c.text("Admins only", 403);
  const csrfError = checkSameOriginCsrf(c.req.raw, { requireProof: true });
  if (csrfError) return c.text(`Forbidden: ${csrfError}`, 403);
  await next();
});

/** Every user with a backup or a running container, and what's known about each. */
admin.get("/users", async (c) => {
  const listing = await c.env.BACKUP_BUCKET.list({ prefix: "users/", delimiter: "/" });
  const subs = [...new Set([
    ...listing.delimitedPrefixes.map((p) => p.split("/")[1]),
    ...(await activeUsers(c.env.BACKUP_BUCKET)),
  ])];
  const users = await Promise.all(subs.map(async (sub) => {
    const backups = await getIndex(c.env.BACKUP_BUCKET, sub).catch(() => []);
    const details = await sandboxFor(c.env, sub).describe();
    const newest = backups.at(-1);
    return { sub, ...details, backups: backups.length, newestBackup: newest?.createdAt ?? null };
  }));
  return c.json({ users });
});

admin.post("/users/:sub/stop", async (c) => {
  await sandboxFor(c.env, c.req.param("sub")).stopWithSnapshot();
  return c.json({ status: "stopped" });
});

admin.post("/users/:sub/snapshot", async (c) => {
  return c.json(await sandboxFor(c.env, c.req.param("sub")).snapshotNow());
});

admin.post("/users/:sub/prune", async (c) => {
  return c.json(await sandboxFor(c.env, c.req.param("sub")).prune());
});

const PREFILL_EMAIL_RE = /^[^\s@<>"']{1,128}@[^\s@<>"']{1,128}$/;

/** Set .env values for a user before their first login, e.g. a personal API key. */
admin.put("/prefill/:email", async (c) => {
  const email = c.req.param("email");
  if (!PREFILL_EMAIL_RE.test(email)) {
    return c.json({ error: "invalid email address" }, 400);
  }
  const body = await c.req.json<Record<string, unknown>>().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json({ error: "body must be a JSON object of single-line strings" }, 400);
  }
  const validated: Record<string, string> = {};
  for (const [key, value] of Object.entries(body)) {
    const keyError = validateEnvName(key);
    if (keyError) {
      return c.json({ error: `invalid key "${key}": ${keyError}` }, 400);
    }
    if (typeof value !== "string" || value.length > 4096 || /[\r\n]/.test(value)) {
      return c.json({ error: `value for "${key}" must be a single-line string of up to 4096 characters` }, 400);
    }
    validated[key] = value;
  }
  await putSealed(c.env.CREDENTIALS_KV, c.env.MASTER_KEY, prefillKey(email), validated);
  return c.json({ ok: true, keys: Object.keys(validated) });
});

const forwardAiAdmin = async (c: { env: Env; req: { url: string; method: string; raw: Request } }) => {
  if (!c.env.AI_PROXY) {
    return new Response("AI proxy is not configured (no AI_PROXY binding)", { status: 503 });
  }
  const url = new URL(c.req.url);
  const rest = url.pathname.replace(/^\/__af\/admin\/ai/, "") || "/";
  const targetPath = rest === "/" ? "/admin" : `/admin${rest}`;
  const headers = new Headers(c.req.raw.headers);
  for (const name of [...headers.keys()]) {
    if (
      name.startsWith("cf-access-") ||
      name.startsWith("x-sandbox-") ||
      name.startsWith("x-af-") ||
      name === "cf-container-target-port" ||
      name === "authorization" ||
      name === "cookie"
    ) {
      headers.delete(name);
    }
  }
  headers.set("X-AF-Admin", "1");
  headers.set("X-AF-Admin-Prefix", "/__af/admin/ai");
  if (c.env.AI_PROXY) {
    headers.set("X-AF-Sync-Available", "1");
  }
  const body = c.req.method === "GET" || c.req.method === "HEAD" ? undefined : await c.req.raw.arrayBuffer();
  return c.env.AI_PROXY.fetch(new Request(`https://ai-proxy.internal${targetPath}${url.search}`, {
    method: c.req.method,
    headers,
    body,
    redirect: "manual",
  }));
};
admin.post("/ai/sync-from-agent-flare", async (c) => {
  if (!c.env.AI_PROXY) {
    return c.text("AI proxy is not configured (no AI_PROXY binding)", 503);
  }
  try {
    const result = await syncTeamsToAiProxy(c.env);
    await audit(c, "ai_proxy.sync_teams", "ai-proxy", { ...result });
    return c.redirect("/__af/admin/ai/teams?synced=1", 303);
  } catch (err) {
    console.error(`[admin:ai-sync] ${err instanceof Error ? err.message : String(err)}`);
    return c.text("Failed to sync roles to AI Proxy", 500);
  }
});
admin.all("/ai", forwardAiAdmin);
admin.all("/ai/*", forwardAiAdmin);

adminScreens(admin, (env, sub) => sandboxFor(env, sub), (bucket) => activeUsers(bucket));
app.route("/__af/admin", admin);
app.all("/__af/*", (c) => c.text("Not found", 404));

// ---------------------------------------------------------------------------
// Everything else: the caller's Hermes webapp
// ---------------------------------------------------------------------------

function isDocumentLoad(request: Request): boolean {
  if (request.method !== "GET" || !(request.headers.get("accept") ?? "").includes("text/html")) return false;
  // A script can send an Accept header, but not this one.
  const mode = request.headers.get("sec-fetch-mode");
  return !mode || mode === "navigate";
}

function notReady(request: Request, status: ReadyState): Response {
  if (status.state === "parked" && isDocumentLoad(request)) {
    return new Response(parkedPage(), {
      status: 503,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (status.state === "capacity" && isDocumentLoad(request)) {
    return new Response(capacityPage(), {
      status: 503,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "60" },
    });
  }
  if (isDocumentLoad(request)) {
    return new Response(startingPage(status), {
      status: status.state === "failed" ? 500 : 503,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "2" },
    });
  }
  return Response.json(
    { error: "starting", status },
    { status: status.state === "failed" ? 500 : 503, headers: { "retry-after": "2" } },
  );
}

/** The request Hermes sees. The Access JWT stays out: the agent has no need for the user's token. */
function forProxy(request: Request): Request {
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.delete("cf-access-jwt-assertion");
  headers.delete("cf-access-authenticated-user-email");
  headers.delete("cf-access-token");
  const cookie = headers.get("cookie");
  if (cookie) {
    const kept = cookie
      .split(";")
      .map((p) => p.trim())
      .filter((p) => !p.startsWith("CF_Authorization="));
    if (kept.length) headers.set("cookie", kept.join("; "));
    else headers.delete("cookie");
  }
  // Addressing is ours to decide; the SDK would act on these.
  for (const name of [...headers.keys()]) {
    if (name.startsWith("x-sandbox-") || name === "cf-container-target-port") headers.delete(name);
  }
  // Hermes trusts these from the Worker, so none of them can be the browser's own values.
  headers.delete("x-forwarded-prefix");
  const clientIp = headers.get("cf-connecting-ip");
  if (clientIp) headers.set("x-forwarded-for", clientIp);
  else headers.delete("x-forwarded-for");
  headers.set("x-forwarded-proto", "https");
  headers.set("x-forwarded-host", url.host);
  return new Request(request, { headers });
}

const handleAgyHubProxy = async (c: {
  env: Env;
  get: <K extends keyof Vars>(key: K) => Vars[K];
  req: { url: string; method: string; raw: Request; header: (name: string) => string | undefined };
  text: (body: string, status?: 403 | 404) => Response;
  json: (body: unknown, status?: 503) => Response;
  redirect: (location: string, status?: 302) => Response;
}) => {
  const url = new URL(c.req.url);
  if (c.env.CODE_HOSTNAME && url.hostname === c.env.CODE_HOSTNAME) {
    return c.text("Not found", 404);
  }
  if (!c.env.DEV_SANDBOX) {
    return c.json({ error: "dev sandbox feature is off (no DEV_SANDBOX binding)" }, 503);
  }
  const access = await resolveAntigravityAccess(c.env, c.get("identity"), c.get("jwt"));
  if (!access.allowed) {
    return new Response("Forbidden: Google Antigravity access is not enabled for your account.", {
      status: 403,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (url.pathname === "/agy-hub" && c.req.method === "GET") {
    return c.redirect(`/agy-hub/${url.search}`, 302);
  }
  const csrfError = checkSameOriginCsrf(c.req.raw, { requireProof: false });
  if (csrfError) return c.text(`Forbidden: ${csrfError}`, 403);

  const isWsUpgrade = c.req.raw.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (isWsUpgrade) {
    const origin = c.req.raw.headers.get("origin")?.trim() ?? "";
    if (!origin || origin !== url.origin) {
      return c.text("Forbidden: websocket origin mismatch", 403);
    }
  }

  const identity = c.get("identity");
  const rest = url.pathname.slice("/agy-hub".length) || "/";
  const targetUrl = new URL(`${rest}${url.search}`, "https://dev-sandbox.internal");
  const proxied = forProxy(c.req.raw);
  const headers = new Headers(proxied.headers);
  headers.set("X-Sandbox-Key", sandboxKeyFor(identity.sub));
  headers.set("X-Sandbox-User-Sub", identity.sub);
  if (identity.email) {
    headers.set("X-Sandbox-User-Email", identity.email);
  }
  headers.set("X-Sandbox-Surface", "agy-hub");
  headers.set("X-Sandbox-May-Start", "0");

  const body =
    isWsUpgrade || proxied.method === "GET" || proxied.method === "HEAD"
      ? undefined
      : await proxied.arrayBuffer();
  const res = await c.env.DEV_SANDBOX.fetch(
    new Request(targetUrl.toString(), {
      method: proxied.method,
      headers,
      body,
    }),
  );
  if (res.status === 101) {
    return res;
  }

  const outHeaders = new Headers(res.headers);
  outHeaders.delete("x-frame-options");
  const location = outHeaders.get("location");
  const nextLocation = rewriteProxyLocation(location, "/agy-hub", url.origin);
  if (nextLocation && nextLocation !== location) {
    outHeaders.set("location", nextLocation);
  }
  const frameOrigin = `https://${c.env.AF_HOSTNAME || url.host}`;
  const csp = outHeaders.get("content-security-policy");
  if (csp) {
    const nextCsp = appendFrameAncestors(csp, frameOrigin);
    if (nextCsp !== null) {
      outHeaders.set("content-security-policy", nextCsp);
    }
  } else {
    outHeaders.set("content-security-policy", `frame-ancestors ${frameOrigin}`);
  }
  const contentType = (outHeaders.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/html")) {
    const html = await res.text();
    outHeaders.delete("content-length");
    outHeaders.delete("content-encoding");
    return new Response(
      rewriteProxyHtml(html, "/agy-hub", outHeaders.get("content-security-policy"), {
        replaceHistoryInIframe: true,
      }),
      {
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
      },
    );
  }
  if (contentType.includes("text/css")) {
    const css = await res.text();
    outHeaders.delete("content-length");
    outHeaders.delete("content-encoding");
    return new Response(rewriteProxyCss(css, "/agy-hub"), {
      status: res.status,
      statusText: res.statusText,
      headers: outHeaders,
    });
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: outHeaders,
  });
};

app.all("/agy-hub", handleAgyHubProxy);
app.all("/agy-hub/*", handleAgyHubProxy);

app.all("*", async (c) => {
  const identity = c.get("identity");
  const url = new URL(c.req.url);

  if (c.env.CODE_HOSTNAME && url.hostname === c.env.CODE_HOSTNAME) {
    if (!c.env.DEV_SANDBOX) {
      return c.json({ error: "dev sandbox feature is off (no DEV_SANDBOX binding)" }, 503);
    }
    const proxyPath = parseCodeProxyPath(url.pathname);
    if (proxyPath?.blocked) {
      return c.text("Invalid proxy port", 400);
    }
    const documentLoad = isDocumentLoad(c.req.raw);
    const proxied = forProxy(c.req.raw);
    const headers = new Headers(proxied.headers);
    headers.set("X-Sandbox-Key", sandboxKeyFor(identity.sub));
    headers.set("X-Sandbox-User-Sub", identity.sub);
    if (identity.email) {
      headers.set("X-Sandbox-User-Email", identity.email);
    }
    headers.set("X-Sandbox-Code-Hostname", c.env.CODE_HOSTNAME);
    headers.set("X-Sandbox-Surface", "code");
    headers.set("X-Sandbox-May-Start", documentLoad && !proxyPath ? "1" : "0");
    if (documentLoad && !proxyPath) {
      const agyAccess = await resolveAntigravityAccess(c.env, identity, c.get("jwt"));
      headers.set("X-Sandbox-Antigravity-Allowed", agyAccess.allowed ? "1" : "0");
    }
    const res = await c.env.DEV_SANDBOX.fetch(new Request(proxied, { headers }));
    if (res.status === 503 && documentLoad && !proxyPath) {
      const body = await res.clone().json<{ state?: string; step?: string; reason?: string }>().catch(() => null);
      if (body?.state === "parked") {
        return new Response(codeParkedPage(body.reason), {
          status: 503,
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return new Response(codeStartingPage(body?.step), {
        status: 503,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "2" },
      });
    }
    if (proxyPath && res.status !== 101) {
      const outHeaders = new Headers(res.headers);
      const location = outHeaders.get("location");
      const nextLocation = rewriteProxyLocation(location, proxyPath.prefix, url.origin);
      if (nextLocation && nextLocation !== location) {
        outHeaders.set("location", nextLocation);
      }
      const csp = outHeaders.get("content-security-policy");
      const nextCsp = appendFrameAncestors(csp, `https://${c.env.CODE_HOSTNAME}`);
      if (nextCsp !== csp && nextCsp !== null) {
        outHeaders.set("content-security-policy", nextCsp);
      }
      const contentType = (outHeaders.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/html")) {
        const html = await res.text();
        outHeaders.delete("content-length");
        outHeaders.delete("content-encoding");
        return new Response(rewriteProxyHtml(html, proxyPath.prefix, outHeaders.get("content-security-policy")), {
          status: res.status,
          statusText: res.statusText,
          headers: outHeaders,
        });
      }
      if (contentType.includes("text/css")) {
        const css = await res.text();
        outHeaders.delete("content-length");
        outHeaders.delete("content-encoding");
        return new Response(rewriteProxyCss(css, proxyPath.prefix), {
          status: res.status,
          statusText: res.statusText,
          headers: outHeaders,
        });
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
      });
    }
    const isTopLevelWorkbench = url.pathname === "/" || url.pathname === "/index.html";
    if (
      documentLoad &&
      res.ok &&
      isTopLevelWorkbench &&
      (res.headers.get("content-type") ?? "").toLowerCase().includes("text/html")
    ) {
      const html = await res.text();
      const outHeaders = new Headers(res.headers);
      outHeaders.delete("content-length");
      outHeaders.delete("content-encoding");
      return new Response(injectCodeWatchdog(html, res.headers.get("content-security-policy")), {
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
      });
    }
    return res;
  }

  const sandbox = sandboxFor(c.env, identity.sub);
  // Only a page load starts a container. An open tab's API calls and socket retries can't.
  const status = await sandbox.ensureReady(identity, url.origin, c.get("jwt"), isDocumentLoad(c.req.raw));
  if (status.state !== "ready") return notReady(c.req.raw, status);

  const request = forProxy(c.req.raw);
  const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
  const connection = request.headers.get("connection")?.toLowerCase().includes("upgrade");
  if (upgrade && connection) {
    return sandbox.wsConnect(request, WEBAPP_PORT);
  }
  // sandbox.fetch picks a port from the request unless both headers are present, and a half-formed
  // upgrade could land on the control port. So anything else goes to the webapp by explicit port.
  return sandbox.containerFetch(request, WEBAPP_PORT);
});

// ---------------------------------------------------------------------------
// Cron: snapshots for running users; retention every two hours
// ---------------------------------------------------------------------------

const PRUNE_CRON = "0 */2 * * *";

async function activeUsers(bucket: R2Bucket): Promise<string[]> {
  const subs: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: "active/", cursor });
    subs.push(...page.objects.map((o) => o.key.slice("active/".length)));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return subs;
}

async function runSnapshots(env: Env): Promise<void> {
  const minutes = Number(env.SNAPSHOT_INTERVAL_MINUTES);
  const intervalMs = (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_SNAPSHOT_INTERVAL_MINUTES) * 60_000;
  await Promise.all((await activeUsers(env.BACKUP_BUCKET)).map(async (sub) => {
    try {
      const result = await sandboxFor(env, sub).snapshotIfDue(intervalMs);
      if ("id" in result) console.log(`[cron:snapshot] ${sub}: ${result.id}`);
    } catch (err) {
      console.error(`[cron:snapshot] ${sub}: ${err instanceof Error ? err.message : err}`);
    }
  }));
}

async function runPrune(env: Env): Promise<void> {
  const listing = await env.BACKUP_BUCKET.list({ prefix: "users/", delimiter: "/" });
  for (const prefix of listing.delimitedPrefixes) {
    const sub = prefix.split("/")[1];
    try {
      const result = await sandboxFor(env, sub).prune();
      if (result?.deleted) console.log(`[cron:prune] ${sub}: deleted ${result.deleted}, kept ${result.kept}`);
    } catch (err) {
      console.error(`[cron:prune] ${sub}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

export default {
  fetch: app.fetch,
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(event.cron === PRUNE_CRON ? runPrune(env) : runSnapshots(env));
  },
} satisfies ExportedHandler<Env>;
