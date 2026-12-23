import { describe, expect, it, vi } from "vitest";
import { buildAiProxySyncPayload, syncTeamsToAiProxy } from "../../src/ai-sync";

function mockBucket(data: Record<string, string>) {
  return {
    get: async (key: string) => {
      const value = data[key];
      if (value === undefined) return null;
      return { json: async () => JSON.parse(value), text: async () => value };
    },
    list: async (opts: { prefix?: string; delimiter?: string }) => {
      const prefix = opts.prefix ?? "";
      const keys = Object.keys(data).filter((k) => k.startsWith(prefix));
      if (opts.delimiter === "/") {
        const prefixes = new Set<string>();
        const objects: { key: string }[] = [];
        for (const k of keys) {
          const rest = k.slice(prefix.length);
          const idx = rest.indexOf("/");
          if (idx >= 0) prefixes.add(`${prefix}${rest.slice(0, idx + 1)}`);
          else objects.push({ key: k });
        }
        return { delimitedPrefixes: [...prefixes], objects, truncated: false };
      }
      return { delimitedPrefixes: [], objects: keys.map((key) => ({ key })), truncated: false };
    },
  } as unknown as R2Bucket;
}

describe("ai-sync", () => {
  it("builds sync payload from roles, assignments, and overrides while counting group rules", async () => {
    const bucket = mockBucket({
      "templates/eng/template.json": JSON.stringify({
        providers: [{ name: "cf", gateway_id: "eng-gw", mode: "api_token", base_url: "https://x", key_env: "K", models: { m: {} } }],
      }),
      "templates/ops/template.json": JSON.stringify({ providers: [] }),
      "config/assignments.json": JSON.stringify({
        default: "eng",
        users: { "Alice@Example.com": "eng" },
        domains: { "Corp.Test": "ops" },
        groups: { "Engineering": "eng" },
      }),
      "config/overrides/alice@example.com.json": JSON.stringify({ role: "ops" }),
      "config/overrides/bob@example.com.json": JSON.stringify({ gateway_id: "bob-gw" }),
    });

    const { payload, groupRulesSkipped } = await buildAiProxySyncPayload(bucket);
    expect(groupRulesSkipped).toBe(1);
    expect(payload).toEqual({
      roles: [
        { id: "eng", name: "eng", gateway_id: "eng-gw" },
        { id: "ops", name: "ops" },
      ],
      assignments: {
        default: "eng",
        users: { "alice@example.com": "ops" },
        domains: { "corp.test": "ops" },
      },
      prune: false,
    });
  });

  it("posts payload to AI_PROXY /admin/sync-teams with X-AF-Admin: 1", async () => {
    let seenReq: Request | null = null;
    const bucket = mockBucket({
      "templates/eng/template.json": JSON.stringify({ providers: [] }),
      "config/assignments.json": JSON.stringify({ users: {}, domains: {} }),
    });
    const result = await syncTeamsToAiProxy({
      BACKUP_BUCKET: bucket,
      AI_PROXY: {
        fetch: vi.fn(async (req: Request) => {
          seenReq = req;
          return new Response(
            JSON.stringify({
              ok: true,
              created_teams: 1,
              existing_teams: 0,
              total_teams: 1,
              synced_users: 0,
              synced_domains: 0,
              default_team: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }),
      } as unknown as Fetcher,
    } as never);

    expect(seenReq!.headers.get("X-AF-Admin")).toBe("1");
    expect(new URL(seenReq!.url).pathname).toBe("/admin/sync-teams");
    expect(result.created_teams).toBe(1);
    expect(result.group_rules_skipped).toBe(0);
  });

  it("throws when AI_PROXY is unbound or returns non-2xx", async () => {
    const bucket = mockBucket({});
    await expect(syncTeamsToAiProxy({ BACKUP_BUCKET: bucket } as never)).rejects.toThrow(/not configured/);
    await expect(
      syncTeamsToAiProxy({
        BACKUP_BUCKET: bucket,
        AI_PROXY: { fetch: async () => new Response("boom", { status: 500 }) } as unknown as Fetcher,
      } as never),
    ).rejects.toThrow(/HTTP 500/);
  });
});
