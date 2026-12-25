/**
 * Gateway for the per-user dev-sandbox sidecar (route A / internal path).
 *
 * The container's plugin speaks plain HTTP to a fake internal hostname; the
 * AgentSandbox DO registers ctx.container.interceptOutboundHttp() for that
 * hostname during hydrate(), routing the request HERE with props {sub}. The
 * sub comes from the DO that verified the user's Access JWT — never from
 * anything the container sends — so the only name-forming input for the
 * sandbox DO is the verified identity. The sidecar Worker is reachable only
 * through the DEV_SANDBOX service binding (workers_dev: false, no routes).
 */
import { createHash } from "node:crypto";
import { getSandbox } from "@cloudflare/sandbox";
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import type { AgentSandbox } from "./sandbox";
import { deriveUserSecret } from "./secrets";

/** Fake hostname the container plugin targets. Must match the intercept in hydrate(). */
export const DEV_SANDBOX_INTERNAL_HOST = "cfsandbox.internal";
export const AI_PROXY_INTERNAL_HOST = "ai.internal";
export const DEFAULT_AI_PROXY_HOSTNAME = "cf-aig-proxy.dev";

const SAFE_SUB_KEY_RE = /^[a-z0-9_-]{1,61}$/;
const KANBAN_API_PREFIX = "/api/plugins/kanban/";

/** Sandbox key derived only from the verified sub. Backwards-compatible for safe subs, collision-resistant otherwise. */
export function sandboxKeyFor(sub: string): string {
  if (!sub) throw new Error("sandboxKeyFor requires a non-empty sub");
  const lower = sub.toLowerCase();
  if (SAFE_SUB_KEY_RE.test(lower)) return `af-${lower}`;
  return `afh-${createHash("sha256").update(sub).digest("hex").slice(0, 32)}`;
}

/**
 * Validates and restricts Kanban gateway paths strictly to `/api/plugins/kanban/<rest>`.
 * Rejects path traversal, percent-encoded dot/slash sequences, backslashes, and double slashes.
 */
export function normalizeKanbanPath(rawPathname: string): string | null {
  if (!rawPathname || rawPathname.includes("\0") || rawPathname.includes("\\")) return null;
  if (/%2e|%2f|%5c|%00/i.test(rawPathname)) return null;
  if (rawPathname.includes("//")) return null;
  const segments = rawPathname.split("/");
  if (segments.some((seg) => seg === "." || seg === "..")) return null;
  if (!rawPathname.startsWith(KANBAN_API_PREFIX)) return null;
  if (rawPathname.length <= KANBAN_API_PREFIX.length) return null;
  return rawPathname;
}

function toB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Mints a short-lived `s2s` bearer token matching `CloudflareAccessProvider._sign()` and
 * accepted by `CloudflareAccessProvider.issued_to_native_app()`.
 */
export async function mintWebappS2sToken(masterKey: string, sub: string, ttlSeconds = 60): Promise<string> {
  const encoder = new TextEncoder();
  const secret = await deriveUserSecret(masterKey, "webapp-auth", sub);
  const nonceBytes = crypto.getRandomValues(new Uint8Array(8));
  const payload = JSON.stringify({
    k: "s2s",
    sub,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    n: toB64Url(nonceBytes),
  });
  const body = toB64Url(encoder.encode(payload));
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return `${body}.${toB64Url(new Uint8Array(sig))}`;
}

function stripUntrustedHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (
      name.startsWith("cf-access-") ||
      name.startsWith("x-af-") ||
      name.startsWith("x-sandbox-") ||
      name === "authorization" ||
      name === "cookie" ||
      name === "cf-container-target-port"
    ) {
      headers.delete(name);
    }
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

export class SandboxGateway extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const binding = this.env.DEV_SANDBOX;
    if (!binding) {
      return json({ error: "dev sandbox feature is off (no DEV_SANDBOX binding)" }, 503);
    }
    const props = (this.ctx as unknown as { props?: { sub?: string; email?: string } }).props;
    const sub = props?.sub;
    if (!sub) {
      return json({ error: "gateway started without an identity" }, 500);
    }

    // Identity is stamped here and never taken from the request: overwrite any
    // client-supplied key and strip anything that could carry credentials.
    const headers = new Headers(request.headers);
    stripUntrustedHeaders(headers);
    headers.set("X-Sandbox-Key", sandboxKeyFor(sub));
    headers.set("X-Sandbox-User-Sub", sub);
    if (props.email) {
      headers.set("X-Sandbox-User-Email", props.email);
    }

    // Bodies are JSON commands the sidecar caps, so buffer rather than stream; the plugin never
    // sends a streaming body. The `sandbox` command's shell is a WebSocket upgrade (GET /pty): it
    // has no body, and the binding's 101 response goes back as it is.
    const body = request.method === "GET" ? undefined : await request.arrayBuffer();
    return binding.fetch(new Request(request, { headers, body }));
  }
}

export class AiProxyGateway extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const binding = this.env.AI_PROXY;
    if (!binding) {
      return json({ error: "AI proxy feature is off (no AI_PROXY binding)" }, 503);
    }
    const props = (this.ctx as unknown as { props?: { sub?: string; email?: string } }).props;
    const sub = props?.sub;
    if (!sub) {
      return json({ error: "gateway started without an identity" }, 500);
    }

    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith("/v1/")) {
      return json({ error: "forbidden path" }, 403);
    }

    // Identity and surface are stamped here and never taken from the container.
    const headers = new Headers(request.headers);
    stripUntrustedHeaders(headers);
    headers.set("X-AF-User", sub);
    if (props.email) {
      headers.set("X-AF-User-Label", props.email);
    }
    headers.set("X-AF-Surface", "hermes");

    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    return binding.fetch(new Request(request, { headers, body }));
  }
}

/**
 * Service-binding entrypoint invoked by `dev-cf-dev-sandbox`'s `KanbanProxyGateway`.
 * Enforces a strict `/api/plugins/kanban/*` allowlist, strips container headers, mints a
 * short-lived `s2s` bearer token, and delegates to `AgentSandbox.kanbanFetch()` (which
 * returns 503 `{ error: "go wake the sandbox" }` without auto-waking an asleep container).
 */
export class KanbanGateway extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const userSub = request.headers.get("X-AF-User-Sub")?.trim();
    if (!userSub || userSub.length > 256 || /[\r\n\0]/.test(userSub)) {
      return json({ error: "gateway started without an identity" }, 500);
    }

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return json({ error: "websocket upgrades are not allowed" }, 403);
    }

    const url = new URL(request.url);
    const safePath = normalizeKanbanPath(url.pathname);
    if (!safePath) {
      return json({ error: "forbidden path" }, 403);
    }

    const headers = new Headers(request.headers);
    stripUntrustedHeaders(headers);
    headers.delete("origin");
    headers.delete("referer");
    headers.delete("host");
    for (const name of [...headers.keys()]) {
      if (name.startsWith("sec-fetch-")) headers.delete(name);
    }

    const token = await mintWebappS2sToken(this.env.MASTER_KEY, userSub);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("X-Forwarded-Proto", "https");
    headers.set("Host", "localhost");

    const headerRecord: Record<string, string> = {};
    for (const [k, v] of headers.entries()) headerRecord[k] = v;

    const method = request.method.toUpperCase();
    const body = method === "GET" || method === "HEAD" ? null : await request.arrayBuffer();

    const sandbox = getSandbox(this.env.Sandbox as never, userSub.toLowerCase(), {
      sleepAfter: this.env.SLEEP_AFTER || "1h",
    }) as unknown as DurableObjectStub<AgentSandbox> & AgentSandbox;
    return sandbox.kanbanFetch(`${safePath}${url.search}`, {
      method,
      headers: headerRecord,
      body,
    });
  }
}
