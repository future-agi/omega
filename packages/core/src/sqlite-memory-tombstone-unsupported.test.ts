import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { evictDecayedMemories, runMemoryMaintenance, runMemoryMaintenanceIfDue } from "@omega/memory/machinery";
import { MemoryTombstoneUnsupportedError, supportsMemoryTombstones } from "@omega/memory/stores";
import { SqliteMemoryStore } from "./sqlite.js";

const DAY = 24 * 60 * 60 * 1000;
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("eviction refuses on the SQLite memory store, and deletes nothing", () => {
  it("throws the named error from both entry points, is skipped by the automatic caller, and every record stays", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-unsupported-sqlite-"));
    dirs.push(dir);
    const store = await SqliteMemoryStore.open(join(dir, "memory.db"));
    const put = (content: string) => store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } });
    await put("stale sqlite lesson one");
    await put("stale sqlite lesson two");
    const before = (await store.list(undefined, { allTenants: true })).map((r) => `${r.id}|${r.content}`).sort();
    expect(before).toHaveLength(2);
    expect(supportsMemoryTombstones(store)).toBe(false);
    const farFuture = () => new Date(Date.now() + 400 * DAY).toISOString();
    await expect(evictDecayedMemories(store, { now: farFuture })).rejects.toBeInstanceOf(MemoryTombstoneUnsupportedError);
    await expect(runMemoryMaintenance(store, { now: farFuture })).rejects.toMatchObject({ code: "MEM_TOMBSTONE_UNSUPPORTED" });
    expect(await runMemoryMaintenanceIfDue(store, { now: farFuture })).toEqual({ ran: false, reason: "unsupported" });
    expect((await store.list(undefined, { allTenants: true })).map((r) => `${r.id}|${r.content}`).sort()).toEqual(before);
  });
});
