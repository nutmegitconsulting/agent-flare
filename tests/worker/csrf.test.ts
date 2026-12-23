import { describe, expect, it } from "vitest";
import { checkSameOriginCsrf } from "../../src/csrf";

const BASE = "https://agents.example.com/__af/admin/theme";

const req = (method: string, headers: Record<string, string> = {}) =>
  new Request(BASE, { method, headers });

describe("checkSameOriginCsrf", () => {
  it("allows safe methods regardless of headers", () => {
    expect(checkSameOriginCsrf(req("GET", { "Sec-Fetch-Site": "cross-site" }), { requireProof: true })).toBeNull();
    expect(checkSameOriginCsrf(req("HEAD"), { requireProof: true })).toBeNull();
    expect(checkSameOriginCsrf(req("OPTIONS"), { requireProof: true })).toBeNull();
  });

  it("allows same-origin Origin, Referer, Sec-Fetch-Site, and X-Requested-With", () => {
    expect(checkSameOriginCsrf(req("POST", { Origin: "https://agents.example.com" }), { requireProof: true })).toBeNull();
    expect(checkSameOriginCsrf(req("POST", { Referer: "https://agents.example.com/__af/admin" }), { requireProof: true })).toBeNull();
    expect(checkSameOriginCsrf(req("POST", { "Sec-Fetch-Site": "same-origin" }), { requireProof: true })).toBeNull();
    expect(checkSameOriginCsrf(req("POST", { "X-Requested-With": "XMLHttpRequest" }), { requireProof: true })).toBeNull();
  });

  it("rejects cross-site Sec-Fetch-Site, mismatched Origin, Origin: null, and bad Referer", () => {
    expect(checkSameOriginCsrf(req("POST", { "Sec-Fetch-Site": "cross-site" }))).toBeTruthy();
    expect(checkSameOriginCsrf(req("POST", { "Sec-Fetch-Site": "same-site" }))).toBeTruthy();
    expect(checkSameOriginCsrf(req("POST", { Origin: "https://evil.example.com" }))).toBeTruthy();
    expect(checkSameOriginCsrf(req("POST", { Origin: "null" }))).toBeTruthy();
    expect(checkSameOriginCsrf(req("POST", { Referer: "https://evil.example.com/page" }))).toBeTruthy();
    expect(checkSameOriginCsrf(req("POST", { Referer: "not-a-valid-url" }))).toBeTruthy();
  });

  it("does not let X-Requested-With override cross-site Origin or Sec-Fetch-Site", () => {
    expect(checkSameOriginCsrf(req("POST", {
      Origin: "https://evil.example.com",
      "X-Requested-With": "fetch",
    }))).toBeTruthy();
    expect(checkSameOriginCsrf(req("POST", {
      "Sec-Fetch-Site": "cross-site",
      "X-Requested-With": "fetch",
    }))).toBeTruthy();
  });

  it("requires proof when requireProof is true or Cookie is present", () => {
    expect(checkSameOriginCsrf(req("POST"), { requireProof: false })).toBeNull();
    expect(checkSameOriginCsrf(req("POST"), { requireProof: true })).toBeTruthy();
    expect(checkSameOriginCsrf(req("POST", { Cookie: "CF_Authorization=abc" }), { requireProof: false })).toBeTruthy();
    expect(checkSameOriginCsrf(req("POST", {
      Cookie: "CF_Authorization=abc",
      Origin: "https://agents.example.com",
    }), { requireProof: false })).toBeNull();
  });
});
