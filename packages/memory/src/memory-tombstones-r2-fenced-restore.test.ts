/**
 * Lens round 3 (security), P3a: a fenced `restoreSnapshot` (`expectedStateFingerprint`) conflicted forever over an id that is erased, live and
 * parked: the fence compared the caller's fingerprint, read before the lock with the live copy in it, against a draft the repair had already
 * stripped of that copy, and the conflict published nothing, so the repair never landed. The fence compares the state as the caller read it, and
 * the repair of the erased id's live copy follows the step in the same publish.
 * Synthetic fixtures (Ana, Bo, Cy); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const inject = vi.hoisted(() => ({ sidecarRename: 0 }));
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

const { FileMemoryStore, memorySnapshotStateFingerprint } = await import("./stores/memory.js");
const { memoryParkedIds } = await import("./stores/memory-tombstones.js");
type Store = InstanceType<typeof FileMemoryStore>;

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.sidecarRename = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_101";
const BO = "Bo keeps the spare key ERASURE_CANARY_102";
const CY = "Cy hides the boathouse key ERASURE_CANARY_103";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };

/** Ana parked; Bo erased, live and parked; Cy live; a bundle that holds Cy alone. */
async function erasedLiveParked() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-r2-fenced-restore-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const open = () => new FileMemoryStore(file, { embedder: null, encryption: false });
  const store = open();
  const cy = await store.put({ ...base, content: CY, tags: ["Cy"] });
  const bundle = await store.exportSnapshot();
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
  await store.tombstone(ana.id, { reason: "decay-eviction" });
  await store.tombstone(bo.id, { reason: "decay-eviction" });
  inject.sidecarRename = 1;
  await expect(store.restore(bo.id)).rejects.toMatchObject({ code: "MEM_TOMBSTONE_RESTORE_PARTIAL" });
  inject.sidecarRename = 0;
  const document = JSON.parse(await readFile(file, "utf8")) as { erased?: { id: string; at: string }[] };
  document.erased = [...(document.erased ?? []), { id: bo.id, at: "2030-01-01T00:00:00.000Z" }];
  await writeFile(file, `${JSON.stringify(document, null, 2)}\n`);
  expect(memoryParkedIds(open()).has(bo.id), "the state under test: Bo is erased, live and parked").toBe(true);
  return { dir, file, open, ana, bo, cy, bundle };
}

/** The fingerprint a caller reads of what the store holds. */
async function fingerprintOf(store: Store): Promise<string> {
  return memorySnapshotStateFingerprint({ records: await store.list(undefined, { allTenants: true }), blocks: await store.listBlocks(), links: await store.listLinks() });
}

describe("R2-P3a: a fenced restore over an erased, live and parked id", () => {
  it("R2-P3a-first-attempt: the restore fenced on the state the caller read resolves, and Bo is neither live nor parked afterwards", async () => {
    const held = await erasedLiveParked();
    const store = held.open();
    const fingerprint = await fingerprintOf(store);
    await store.restoreSnapshot(held.bundle, { expectedStateFingerprint: fingerprint });
    const reopened = held.open();
    expect((await reopened.list()).some((record) => record.id === held.bo.id), "Bo is not live").toBe(false);
    expect(memoryParkedIds(reopened).has(held.bo.id), "Bo is not parked").toBe(false);
    expect(memoryParkedIds(reopened).has(held.ana.id), "Ana stays parked").toBe(true);
    expect((await reopened.list()).map((record) => record.id), "Cy is live once").toEqual([held.cy.id]);
  });

  it("R2-P3a-retry: a caller that reads again after a conflict is not refused a second time", async () => {
    const held = await erasedLiveParked();
    let conflicts = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const store = held.open();
      try {
        await store.restoreSnapshot(held.bundle, { expectedStateFingerprint: await fingerprintOf(store) });
        break;
      } catch (error) {
        if ((error as { name?: string }).name !== "MemorySnapshotRestoreConflictError") throw error;
        conflicts += 1;
      }
    }
    expect(conflicts, "no conflict that a re-read does not clear").toBeLessThanOrEqual(1);
    expect((await held.open().list()).map((record) => record.id)).toEqual([held.cy.id]);
  });

  it("R2-P3a-real-conflict: a fingerprint of another state still conflicts, and writes nothing", async () => {
    const held = await erasedLiveParked();
    const store = held.open();
    await expect(store.restoreSnapshot(held.bundle, { expectedStateFingerprint: "0".repeat(64) })).rejects.toMatchObject({ name: "MemorySnapshotRestoreConflictError" });
    expect((await held.open().list()).some((record) => record.id === held.bo.id), "nothing was written").toBe(true);
  });
});
