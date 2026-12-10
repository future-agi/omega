/**
 * Lens round 3 (security), F-1 and F-2 (P2): the value-free repair entry of a parked copy's removal.
 *
 * - F-1: `restoreSnapshot(bundle, { replaceOperations: true })` over a live and parked id drops the entry the pre-repair wrote in its own
 *   publish; the second step then removed the copy before its own document publish, so a failed publish lost the copy with no entry.
 *   The entry survives `replaceOperations`, and no copy goes without its entry.
 * - F-2: an entry written for a copy that the same publish does not remove (a bundle without the id drops the live copy; the id stays
 *   legitimately parked) suppressed the entry of a later real repair. An entry is decided after the step, and a restore of the parked
 *   copy opens a new repair event.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ sidecarRename: 0, documentRename: 0, documentPasses: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    // The sidecar's publish fails with EIO the next `sidecarRename` times.
    renameSync: (from: string, to: string) => {
      if (inject.sidecarRename > 0 && to.endsWith(".tombstones.json")) {
        inject.sidecarRename -= 1;
        throw Object.assign(new Error("injected EIO on the sidecar rename"), { code: "EIO" });
      }
      return actual.renameSync(from, to);
    }
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    // The record document's publish fails with EIO `documentRename` times, after `documentPasses` publishes that land.
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (inject.documentRename > 0 && String(to).endsWith("memory.json")) {
        if (inject.documentPasses > 0) { inject.documentPasses -= 1; return actual.rename(from, to); }
        inject.documentRename -= 1;
        throw Object.assign(new Error("injected EIO on the document rename"), { code: "EIO" });
      }
      return actual.rename(from, to);
    }
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");
const { memoryParkedIds } = await import("./stores/memory-tombstones.js");
type Store = InstanceType<typeof FileMemoryStore>;

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.sidecarRename = 0; inject.documentRename = 0; inject.documentPasses = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_61";
const BO = "Bo keeps the spare key ERASURE_CANARY_62";
const CY = "Cy hides the boathouse key ERASURE_CANARY_63";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

/** Ana parked, Bo live and parked (a restore whose second step failed), Cy live; a bundle that holds Bo and Cy, and one that holds Cy alone. */
async function liveAndParked() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r2-repair-entry-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const open = () => new FileMemoryStore(file, { embedder: null, encryption: false });
  const store = open();
  const cy = await store.put({ ...base, content: CY, tags: ["Cy"] });
  const withoutBo = await store.exportSnapshot(); // Cy alone
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
  await store.tombstone(ana.id, { reason: "decay-eviction" });
  const withBo = await store.exportSnapshot(); // Bo and Cy live
  await store.tombstone(bo.id, { reason: "decay-eviction" });
  await breakRestore(store, bo.id);
  expect(memoryParkedIds(open()).has(bo.id), "the state under test: Bo is live and parked").toBe(true);
  return { dir, file, open, ana, bo, cy, withBo, withoutBo };
}

/** A restore whose second step (the parked copy's removal) fails: the id is live and parked. */
async function breakRestore(store: Store, id: string): Promise<void> {
  inject.sidecarRename = 1;
  await expect(store.restore(id)).rejects.toMatchObject({ code: "MEM_TOMBSTONE_RESTORE_PARTIAL" });
  inject.sidecarRename = 0;
}

/** The repair entries of the operation log, each without any id, content or tag. */
async function repairEntries(store: Store) {
  const entries = (await store.listOperations()).filter((op) => op.metadata?.op === "parked_copy_repair");
  for (const entry of entries) {
    expect(JSON.stringify(entry)).not.toContain("ERASURE_CANARY");
    expect(entry).not.toHaveProperty("memoryId");
  }
  return entries.map((entry) => ({ reason: entry.metadata?.reason, count: entry.metadata?.count }));
}

describe("R2-F-1: the repair entry survives replaceOperations and goes before the copy", () => {
  it("R2-F-1-entry-survives: restoreSnapshot with replaceOperations over a live and parked id leaves one live_wins entry, though the second step's document publish fails", async () => {
    const held = await liveAndParked();
    const store = held.open();
    inject.documentPasses = 1; // the restore's own publish lands; the next document publish (the second step's) fails
    inject.documentRename = 1;
    await store.restoreSnapshot(held.withBo, { replaceOperations: true }).catch(() => undefined);
    inject.documentRename = 0;
    inject.documentPasses = 0;
    const reopened = held.open();
    const parked = memoryParkedIds(reopened).has(held.bo.id);
    const entries = await repairEntries(reopened);
    if (!parked) expect(entries, "a copy that is gone has its value-free entry").toEqual([{ reason: "live_wins", count: 1 }]);
    expect(entries, "the entry is published with the restore").toEqual([{ reason: "live_wins", count: 1 }]);
    expect((await reopened.list()).filter((record) => record.id === held.bo.id), "Bo is live once").toHaveLength(1);
  });

  it("R2-F-1-plain: restoreSnapshot with replaceOperations that completes leaves Bo live once, not parked, with one entry", async () => {
    const held = await liveAndParked();
    await held.open().restoreSnapshot(held.withBo, { replaceOperations: true });
    const reopened = held.open();
    expect(memoryParkedIds(reopened).has(held.bo.id)).toBe(false);
    expect(memoryParkedIds(reopened).has(held.ana.id), "Ana stays parked").toBe(true);
    expect(await repairEntries(reopened)).toEqual([{ reason: "live_wins", count: 1 }]);
  });
});

describe("R2-F-2: an entry is written for a copy the publish removes, and a later real repair gets its own", () => {
  it("R2-F-2-no-entry-for-surviving-copy: a restore whose bundle lacks Bo drops the live copy, leaves Bo parked, and writes no repair entry", async () => {
    const held = await liveAndParked();
    await held.open().restoreSnapshot(held.withoutBo);
    const reopened = held.open();
    expect(memoryParkedIds(reopened).has(held.bo.id), "Bo stays legitimately parked").toBe(true);
    expect((await reopened.list()).some((record) => record.id === held.bo.id), "Bo is not live").toBe(false);
    expect(await repairEntries(reopened), "no copy was removed, so no entry").toEqual([]);
  });

  it("R2-F-2-later-repair: after that restore, a later real repair of Bo writes its entry", async () => {
    const held = await liveAndParked();
    await held.open().restoreSnapshot(held.withoutBo);
    await breakRestore(held.open(), held.bo.id); // Bo is live and parked again
    const reopened = held.open();
    await reopened.listTombstones(); // the repair
    expect(memoryParkedIds(held.open()).has(held.bo.id)).toBe(false);
    expect(await repairEntries(reopened)).toEqual([{ reason: "live_wins", count: 1 }]);
  });

  it("R2-F-2-restore-opens-a-new-event: an entry of an earlier repair of the copy does not suppress the entry of a repair after the copy was restored again", async () => {
    const held = await liveAndParked();
    inject.sidecarRename = 1; // a put's second step fails: its entry is written, the copy stays
    await held.open().put({ ...base, content: "Dee labels the compost bins", tags: [] });
    inject.sidecarRename = 0;
    expect(memoryParkedIds(held.open()).has(held.bo.id), "the copy is still parked").toBe(true);
    await held.open().restoreSnapshot(held.withoutBo); // Bo's live copy goes; the parked copy stays
    await breakRestore(held.open(), held.bo.id); // restored again: live and parked again
    const reopened = held.open();
    await reopened.listTombstones();
    expect(memoryParkedIds(held.open()).has(held.bo.id)).toBe(false);
    expect(await repairEntries(reopened), "one entry per repair event").toEqual([{ reason: "live_wins", count: 1 }, { reason: "live_wins", count: 1 }]);
  });
});
