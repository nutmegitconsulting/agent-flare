import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeInputsHash,
  ensureContainerImage,
  lookupManifestDigest,
  parseWranglerJson,
} from "../../scripts/ensure-container-image.mjs";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const REPO = "agent-flare-dev-agentsandbox";
const DIGEST = "sha256:1111111111111111111111111111111111111111111111111111111111111111";

const tempDirs: string[] = [];
function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "af-img-hash-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "Dockerfile"), "FROM scratch\n");
  writeFileSync(join(dir, "start-hermes.sh"), "#!/bin/sh\n");
  mkdirSync(join(dir, "container", "sub"), { recursive: true });
  writeFileSync(join(dir, "container", "sub", "a.py"), "print('a')\n");
  writeFileSync(join(dir, "unrelated.ts"), "export const x = 1;\n");
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ensure-container-image", () => {
  it("computes deterministic hash ignoring unrelated files and tracking content/name changes", () => {
    const dir = makeFixture();
    const h1 = computeInputsHash(dir);
    expect(h1).toMatch(/^[a-f0-9]{16}$/);
    expect(computeInputsHash(dir)).toBe(h1);

    writeFileSync(join(dir, "unrelated.ts"), "export const x = 2;\n");
    expect(computeInputsHash(dir)).toBe(h1);

    writeFileSync(join(dir, "container", "sub", "a.py"), "print('b')\n");
    const h2 = computeInputsHash(dir);
    expect(h2).not.toBe(h1);

    rmSync(join(dir, "container", "sub", "a.py"));
    writeFileSync(join(dir, "container", "sub", "b.py"), "print('b')\n");
    expect(computeInputsHash(dir)).not.toBe(h2);
  });

  it("throws when Dockerfile is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "af-img-empty-"));
    tempDirs.push(dir);
    expect(() => computeInputsHash(dir)).toThrow(/Dockerfile not found/);
  });

  it("parses JSON after Wrangler banner lines", () => {
    expect(parseWranglerJson('{"password":"abc"}')).toEqual({ password: "abc" });
    expect(parseWranglerJson('├ Getting credentials\n│\n{"password":"xyz"}\n')).toEqual({ password: "xyz" });
  });

  it("handles manifest HEAD 200, 404, and errors", async () => {
    const okFetch = vi.fn(async () => new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } }));
    expect(await lookupManifestDigest({ accountId: ACCOUNT_ID, repo: REPO, tag: "ch-1", password: "pw", fetcher: okFetch })).toBe(DIGEST);

    const missFetch = vi.fn(async () => new Response(null, { status: 404 }));
    expect(await lookupManifestDigest({ accountId: ACCOUNT_ID, repo: REPO, tag: "ch-1", password: "pw", fetcher: missFetch })).toBeNull();

    const errFetch = vi.fn(async () => new Response(null, { status: 500 }));
    await expect(lookupManifestDigest({ accountId: ACCOUNT_ID, repo: REPO, tag: "ch-1", password: "pw", fetcher: errFetch })).rejects.toThrow(/HTTP 500/);
  });

  it("skips build on cache hit", async () => {
    const dir = makeFixture();
    const buildAndPush = vi.fn();
    const fetcher = vi.fn(async () => new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } }));

    const result = await ensureContainerImage({
      accountId: ACCOUNT_ID,
      repo: REPO,
      rootDir: dir,
      getPassword: async () => "pw",
      buildAndPush,
      fetcher,
    });

    expect(result.cacheHit).toBe(true);
    expect(result.ref).toBe(`registry.cloudflare.com/${ACCOUNT_ID}/${REPO}:ch-${result.hash}`);
    expect(result.digestRef).toBe(`registry.cloudflare.com/${ACCOUNT_ID}/${REPO}@${DIGEST}`);
    expect(buildAndPush).not.toHaveBeenCalled();
  });

  it("builds and resolves digest on cache miss", async () => {
    const dir = makeFixture();
    const buildAndPush = vi.fn();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } }));

    const result = await ensureContainerImage({
      accountId: ACCOUNT_ID,
      repo: REPO,
      rootDir: dir,
      pinDigest: true,
      getPassword: async () => "pw",
      buildAndPush,
      fetcher,
    });

    expect(result.cacheHit).toBe(false);
    expect(buildAndPush).toHaveBeenCalledTimes(1);
    expect(buildAndPush).toHaveBeenCalledWith({ repo: REPO, tag: `ch-${result.hash}` });
    expect(result.ref).toBe(`registry.cloudflare.com/${ACCOUNT_ID}/${REPO}@${DIGEST}`);
  });

  it("rebuilds when forceRebuild is true", async () => {
    const dir = makeFixture();
    const buildAndPush = vi.fn();
    const fetcher = vi.fn(async () => new Response(null, { status: 200, headers: { "docker-content-digest": DIGEST } }));

    const result = await ensureContainerImage({
      accountId: ACCOUNT_ID,
      repo: REPO,
      rootDir: dir,
      forceRebuild: true,
      getPassword: async () => "pw",
      buildAndPush,
      fetcher,
    });

    expect(result.cacheHit).toBe(false);
    expect(buildAndPush).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("short-circuits when overrideImage is provided", async () => {
    const getPassword = vi.fn();
    const buildAndPush = vi.fn();
    const override = `registry.cloudflare.com/${ACCOUNT_ID}/${REPO}:custom`;
    const result = await ensureContainerImage({
      accountId: ACCOUNT_ID,
      repo: REPO,
      overrideImage: override,
      getPassword,
      buildAndPush,
    });

    expect(result.ref).toBe(override);
    expect(getPassword).not.toHaveBeenCalled();
    expect(buildAndPush).not.toHaveBeenCalled();
  });
});
