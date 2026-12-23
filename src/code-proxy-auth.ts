/**
 * Same-site session cookie auth and CSP helpers for subdomain-per-port proxying
 * (`https://<port>-<CODE_HOSTNAME>`).
 *
 * Uses HKDF-SHA256 derived from MASTER_KEY to sign a compact HMAC-SHA256 token
 * scoped to the parent domain (`Domain=.hermes-test.app; SameSite=Lax; HttpOnly; Secure`).
 * This lets cross-origin iframes on ephemeral forwarded ports (e.g. Google Antigravity)
 * authenticate without hitting Cloudflare Access's unframeable 302 login redirect.
 */

export const CODE_PROXY_COOKIE_NAME = "af_code_proxy";
export const CODE_PROXY_MAX_TTL_SECONDS = 8 * 3600;
const CODE_PORT = 3000;

export interface CodeProxySession {
  sub: string;
  email: string;
  codeHost: string;
  exp: number;
}

const encoder = new TextEncoder();

function toB64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function hmacKey(masterKey: string): Promise<CryptoKey> {
  if (!masterKey || masterKey.length < 32) {
    throw new Error("MASTER_KEY must be set (32+ characters)");
  }
  const base = await crypto.subtle.importKey("raw", encoder.encode(masterKey), "HKDF", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode("agent-flare-v1"), info: encoder.encode("code-proxy-session:v1") },
    base,
    256,
  );
  return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/**
 * Returns the parent domain after the first label iff it still contains a dot
 * (e.g. `"code-dev.hermes-test.app"` -> `"hermes-test.app"`, `"hermes-test.app"` -> `null`).
 */
export function parentDomainOf(hostname: string): string | null {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, "");
  const dot = lower.indexOf(".");
  if (dot <= 0) return null;
  const parent = lower.slice(dot + 1);
  return parent.includes(".") ? parent : null;
}

/**
 * Parses `<port>-<codeHostname>` and returns the numeric port if valid (`1024..65535`, `!== 3000`).
 */
export function parseCodePortHostname(hostname: string, codeHostname: string): number | null {
  const host = hostname.trim().toLowerCase();
  const code = codeHostname.trim().toLowerCase();
  if (!host || !code) return null;
  const suffix = `-${code}`;
  if (!host.endsWith(suffix)) return null;
  const prefix = host.slice(0, host.length - suffix.length);
  if (!/^\d{4,5}$/.test(prefix)) return null;
  const port = Number(prefix);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === CODE_PORT) return null;
  return port;
}

export async function signCodeProxyToken(session: CodeProxySession, masterKey: string): Promise<string> {
  const payloadB64 = toB64Url(encoder.encode(JSON.stringify(session)));
  const key = await hmacKey(masterKey);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64)));
  return `${payloadB64}.${toB64Url(sig)}`;
}

function readCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length) || null;
    }
  }
  return null;
}

export async function verifyCodeProxyCookie(
  cookieHeader: string | null,
  expectedCodeHost: string,
  masterKey: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<CodeProxySession | null> {
  const raw = readCookieValue(cookieHeader, CODE_PROXY_COOKIE_NAME);
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payloadB64, sigB64] = parts;
  try {
    const key = await hmacKey(masterKey);
    const sigBytes = fromB64Url(sigB64);
    const valid = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(payloadB64));
    if (!valid) return null;
    const parsed = JSON.parse(new TextDecoder().decode(fromB64Url(payloadB64))) as Partial<CodeProxySession>;
    if (
      typeof parsed.sub !== "string" ||
      !parsed.sub ||
      typeof parsed.email !== "string" ||
      !parsed.email ||
      typeof parsed.codeHost !== "string" ||
      parsed.codeHost.toLowerCase() !== expectedCodeHost.trim().toLowerCase() ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= nowSec
    ) {
      return null;
    }
    return {
      sub: parsed.sub,
      email: parsed.email,
      codeHost: parsed.codeHost.toLowerCase(),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function buildCodeProxySetCookie(
  token: string,
  codeHostname: string,
  maxAgeSeconds: number,
): string | null {
  const parent = parentDomainOf(codeHostname);
  if (!parent) return null;
  const ttl = Math.max(1, Math.min(CODE_PROXY_MAX_TTL_SECONDS, Math.floor(maxAgeSeconds)));
  return `${CODE_PROXY_COOKIE_NAME}=${token}; Domain=.${parent}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${ttl}`;
}

/**
 * Appends `origin` to every `frame-ancestors` directive in a CSP header if not already present.
 * Preserves comma-separated multi-policy CSP headers.
 */
export function appendFrameAncestors(cspHeader: string | null, origin: string): string | null {
  if (!cspHeader || !origin) return cspHeader;
  const target = origin.trim();
  if (!target) return cspHeader;
  const policies = cspHeader.split(",");
  let changed = false;
  const nextPolicies = policies.map((policy) => {
    const directives = policy.split(";");
    const nextDirectives = directives.map((raw) => {
      const trimmed = raw.trim();
      if (!/^frame-ancestors(?:\s|$)/i.test(trimmed)) return raw;
      const tokens = trimmed.split(/\s+/);
      if (tokens.slice(1).some((t) => t.toLowerCase() === target.toLowerCase())) {
        return raw;
      }
      changed = true;
      const leading = raw.match(/^\s*/)?.[0] ?? "";
      return `${leading}${trimmed} ${target}`;
    });
    return nextDirectives.join(";");
  });
  return changed ? nextPolicies.join(",") : cspHeader;
}
