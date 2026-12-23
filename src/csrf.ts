/**
 * In-Worker same-origin CSRF check for mutating requests.
 *
 * Complements Cloudflare WAF rules as defense-in-depth so a missing or
 * bypassed edge rule never leaves state-changing routes unprotected.
 */

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export interface CsrfOptions {
  /** Require explicit same-origin proof even when no Cookie header is present. */
  requireProof?: boolean;
}

/**
 * Returns an error reason string if the request fails same-origin CSRF checks,
 * or `null` when allowed.
 */
export function checkSameOriginCsrf(request: Request, options?: CsrfOptions): string | null {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return null;

  const expectedOrigin = new URL(request.url).origin;
  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase() ?? null;
  if (secFetchSite !== null && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return "cross-site request blocked";
  }

  const origin = request.headers.get("origin")?.trim() ?? null;
  let originOk = false;
  let refererOk = false;
  if (origin !== null) {
    if (origin !== expectedOrigin) return "origin mismatch";
    originOk = true;
  } else {
    const referer = request.headers.get("referer")?.trim() ?? null;
    if (referer !== null) {
      let parsed: URL;
      try {
        parsed = new URL(referer);
      } catch {
        return "invalid referer";
      }
      if (parsed.origin !== expectedOrigin) return "referer origin mismatch";
      refererOk = true;
    }
  }

  const hasRequestedWith = Boolean(request.headers.get("x-requested-with")?.trim());
  const hasProof = originOk || refererOk || secFetchSite === "same-origin" || hasRequestedWith;

  if ((options?.requireProof || request.headers.get("cookie") !== null) && !hasProof) {
    return "missing same-origin proof";
  }

  return null;
}
