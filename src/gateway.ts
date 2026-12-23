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
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";

/** Fake hostname the container plugin targets. Must match the intercept in hydrate(). */
export const DEV_SANDBOX_INTERNAL_HOST = "cfsandbox.internal";
export const AI_PROXY_INTERNAL_HOST = "ai.internal";
export const DEFAULT_AI_PROXY_HOSTNAME = "cf-aig-proxy.dev";

const SAFE_SUB_KEY_RE = /^[a-z0-9_-]{1,61}$/;

/** Sandbox key derived only from the verified sub. Backwards-compatible for safe subs, collision-resistant otherwise. */
export function sandboxKeyFor(sub: string): string {
  if (!sub) throw new Error("sandboxKeyFor requires a non-empty sub");
  const lower = sub.toLowerCase();
  if (SAFE_SUB_KEY_RE.test(lower)) return `af-${lower}`;
  return `afh-${createHash("sha256").update(sub).digest("hex").slice(0, 32)}`;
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
