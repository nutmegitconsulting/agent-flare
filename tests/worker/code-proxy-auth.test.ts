import { describe, expect, it } from "vitest";
import {
  appendFrameAncestors,
  buildCodeProxySetCookie,
  parentDomainOf,
  parseCodePortHostname,
  signCodeProxyToken,
  verifyCodeProxyCookie,
} from "../../src/code-proxy-auth";

const MASTER_KEY = "0123456789abcdef0123456789abcdef";

describe("code-proxy-auth", () => {
  it("extracts parent domain only when it still contains a dot", () => {
    expect(parentDomainOf("code-dev.hermes-test.app")).toBe("hermes-test.app");
    expect(parentDomainOf("code.example.com")).toBe("example.com");
    expect(parentDomainOf("hermes-test.app")).toBeNull();
    expect(parentDomainOf("localhost")).toBeNull();
  });

  it("parses valid port hostnames and blocks port 3000 and out-of-range ports", () => {
    expect(parseCodePortHostname("40575-code-dev.hermes-test.app", "code-dev.hermes-test.app")).toBe(40575);
    expect(parseCodePortHostname("1024-CODE-DEV.HERMES-TEST.APP", "code-dev.hermes-test.app")).toBe(1024);
    expect(parseCodePortHostname("65535-code-dev.hermes-test.app", "code-dev.hermes-test.app")).toBe(65535);
    expect(parseCodePortHostname("3000-code-dev.hermes-test.app", "code-dev.hermes-test.app")).toBeNull();
    expect(parseCodePortHostname("80-code-dev.hermes-test.app", "code-dev.hermes-test.app")).toBeNull();
    expect(parseCodePortHostname("1023-code-dev.hermes-test.app", "code-dev.hermes-test.app")).toBeNull();
    expect(parseCodePortHostname("65536-code-dev.hermes-test.app", "code-dev.hermes-test.app")).toBeNull();
    expect(parseCodePortHostname("aigw.hermes-test.app", "code-dev.hermes-test.app")).toBeNull();
    expect(parseCodePortHostname("40575-other.hermes-test.app", "code-dev.hermes-test.app")).toBeNull();
  });

  it("signs and verifies same-site cookies and rejects expiry, tamper, and codeHost mismatch", async () => {
    const nowSec = 1_800_000_000;
    const token = await signCodeProxyToken(
      { sub: "User-1", email: "alice@example.com", codeHost: "code-dev.hermes-test.app", exp: nowSec + 3600 },
      MASTER_KEY,
    );
    const setCookie = buildCodeProxySetCookie(token, "code-dev.hermes-test.app", 3600);
    expect(setCookie).toContain("Domain=.hermes-test.app");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");

    const ok = await verifyCodeProxyCookie(
      `other=1; af_code_proxy=${token}`,
      "code-dev.hermes-test.app",
      MASTER_KEY,
      nowSec,
    );
    expect(ok).toEqual({
      sub: "User-1",
      email: "alice@example.com",
      codeHost: "code-dev.hermes-test.app",
      exp: nowSec + 3600,
    });

    // Expired
    expect(
      await verifyCodeProxyCookie(`af_code_proxy=${token}`, "code-dev.hermes-test.app", MASTER_KEY, nowSec + 3601),
    ).toBeNull();
    // Wrong codeHost
    expect(
      await verifyCodeProxyCookie(`af_code_proxy=${token}`, "code-other.hermes-test.app", MASTER_KEY, nowSec),
    ).toBeNull();
    // Tampered signature
    const tampered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(
      await verifyCodeProxyCookie(`af_code_proxy=${tampered}`, "code-dev.hermes-test.app", MASTER_KEY, nowSec),
    ).toBeNull();
    // Missing cookie
    expect(await verifyCodeProxyCookie(null, "code-dev.hermes-test.app", MASTER_KEY, nowSec)).toBeNull();
  });

  it("appends origin to frame-ancestors including comma-separated multi-policy CSP", () => {
    const agyCsp =
      "frame-ancestors 'self' http://localhost:* https://localhost:* vscode-webview:; report-uri https://csp.withgoogle.com/csp/JetskiWeb, img-src 'self' data: https:";
    expect(appendFrameAncestors(agyCsp, "https://code-dev.hermes-test.app")).toBe(
      "frame-ancestors 'self' http://localhost:* https://localhost:* vscode-webview: https://code-dev.hermes-test.app; report-uri https://csp.withgoogle.com/csp/JetskiWeb, img-src 'self' data: https:",
    );
    // Idempotent when already present
    const once = appendFrameAncestors(agyCsp, "https://code-dev.hermes-test.app");
    expect(appendFrameAncestors(once, "https://code-dev.hermes-test.app")).toBe(once);
    // Untouched when no frame-ancestors directive exists
    expect(appendFrameAncestors("default-src 'self'", "https://code-dev.hermes-test.app")).toBe("default-src 'self'");
    expect(appendFrameAncestors(null, "https://code-dev.hermes-test.app")).toBeNull();
  });
});
