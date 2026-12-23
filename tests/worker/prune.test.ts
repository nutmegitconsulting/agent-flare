import { describe, expect, it } from "vitest";
import { pruneSnapshots } from "../../src/prune";

function fakeBucket(initial: Record<string, string>) {
  const objects = new Map<string, string>(Object.entries(initial));
  const deleted: string[] = [];
  const bucket = {
    get: async (key: string) => (objects.has(key) ? { json: async () => JSON.parse(objects.get(key)!) } : null),
    put: async (key: string, value: string) => void objects.set(key, value),
    delete: async (key: string) => {
      deleted.push(key);
      objects.delete(key);
    },
  } as unknown as R2Bucket;
  return { bucket, objects, deleted };
}

describe("pruneSnapshots (MEDIUM-11)", () => {
  it("never deletes hold/-marked (handle.format) entries and preserves them in the index", async () => {
    const heldEntry = {
      id: "held-legacy-backup",
      dir: "/home/.agent-flare-stage",
      createdAt: "2020-01-01T00:00:00.000Z",
      handle: { id: "held-legacy-backup", dir: "/home/.agent-flare-stage", format: "tar.zst" },
    };
    // Build many old active backups in the same day/week so pruning deletes most of them.
    const activeEntries = Array.from({ length: 12 }, (_, i) => ({
      id: `active-${i}`,
      dir: "/home/.agent-flare-stage",
      createdAt: `2025-01-01T00:${String(i).padStart(2, "0")}:00.000Z`,
      handle: { id: `active-${i}`, dir: "/home/.agent-flare-stage" },
    }));
    const indexKey = "users/user-1/backups-index.json";
    const initial: Record<string, string> = {
      [indexKey]: JSON.stringify([heldEntry, ...activeEntries]),
      "backups/held-legacy-backup/data.sqsh": "hold",
      "backups/held-legacy-backup/meta.json": "hold",
    };
    for (const e of activeEntries) {
      initial[`backups/${e.id}/data.sqsh`] = "sqsh";
      initial[`backups/${e.id}/meta.json`] = "meta";
    }
    const { bucket, objects, deleted } = fakeBucket(initial);

    const res = await pruneSnapshots(bucket, "user-1");
    expect(res.deleted).toBeGreaterThan(0);
    expect(res.kept).toBeGreaterThan(0);
    expect(deleted).not.toContain("backups/held-legacy-backup/data.sqsh");
    expect(deleted).not.toContain("backups/held-legacy-backup/meta.json");
    expect(objects.has("backups/held-legacy-backup/data.sqsh")).toBe(true);

    const updated = JSON.parse(objects.get(indexKey)!) as { id: string }[];
    expect(updated.some((e) => e.id === "held-legacy-backup")).toBe(true);
    expect(updated.some((e) => e.id === "active-11")).toBe(true);
  });

  it("returns without rewriting or deleting when only held entries exist", async () => {
    const indexKey = "users/user-1/backups-index.json";
    const heldEntry = {
      id: "held-only",
      dir: "/home/.agent-flare-stage",
      createdAt: "2020-01-01T00:00:00.000Z",
      handle: { id: "held-only", dir: "/home/.agent-flare-stage", format: "tar.zst" },
    };
    const { bucket, deleted, objects } = fakeBucket({
      [indexKey]: JSON.stringify([heldEntry]),
      "backups/held-only/data.sqsh": "hold",
    });
    expect(await pruneSnapshots(bucket, "user-1")).toEqual({ kept: 0, deleted: 0 });
    expect(deleted).toHaveLength(0);
    expect(objects.has("backups/held-only/data.sqsh")).toBe(true);
  });
});
