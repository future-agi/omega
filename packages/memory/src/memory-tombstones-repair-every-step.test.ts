/**
 * Lens round 2 (security), L1B-4: the live-wins repair (ruling 2: a parked id is never both live and parked; ruling 3: an erased id
 * never comes back) runs at the start of every locked step of a file store, not only in the tombstone API's locked opens.
 *
 * `restoreSnapshot`, `importPortableState`, `applyConsolidationWrite`, `put` and a plain `delete` are locked steps. After a restore
 * whose second step failed (the id is live and parked), a fresh store object's next step of any of these leaves the id live once and not
 * parked, and writes one value-free entry. An id that is erased, live and parked loses both copies, whatever the step.
 * Synthetic fixtures (Ana, Bo, Cy, Dee); canaries ERASURE_CANARY_<n>.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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

const { FileMemoryStore, applyFileMemoryConsolidationBatch, rollbackFileMemoryConsolidationBatch } = await import("./stores/memory.js");
const { memoryParkedIds } = await import("./stores/memory-tombstones.js");
type Store = InstanceType<typeof FileMemoryStore>;
type Record = Awaited<ReturnType<Store["put"]>>;

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.sidecarRename = 0; });

const ANA = "Ana waters the ferns ERASURE_CANARY_41";
const BO = "Bo keeps the spare key ERASURE_CANARY_42";
const CY = "Cy hides the boathouse key ERASURE_CANARY_43";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const portable = (records: readonly Record[]) => ({ records, blocks: [], links: [], operations: [] });

/** Ana parked, Bo live and parked (a restore whose second step failed), Cy live; plus a bundle taken while Bo and Cy were live. */
async function liveAndParked() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-repair-every-step-"));
  dirs.push(dir);
  const file = path.join(dir, "memory.json");
  const open = () => new FileMemoryStore(file, { embedder: null, encryption: false });
  const store = open();
  const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
  const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
  const cy = await store.put({ ...base, content: CY, tags: ["Cy"] });
  await store.tombstone(ana.id, { reason: "decay-eviction" });
  const bundle = await store.exportSnapshot(); // Bo and Cy live
  await store.tombstone(bo.id, { reason: "decay-eviction" });
  inject.sidecarRename = 1; // the restore's first step publishes the record; its second step (the parked-copy removal) fails
  await expect(store.restore(bo.id)).rejects.toMatchObject({ code: "MEM_TOMBSTONE_RESTORE_PARTIAL" });
  inject.sidecarRename = 0;
  expect(memoryParkedIds(open()).has(bo.id), "the state under test: Bo is live and parked").toBe(true);
  return { dir, file, open, ana, bo, cy, bundle };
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

const STEPS: readonly { readonly name: string; readonly run: (store: Store, held: Awaited<ReturnType<typeof liveAndParked>>) => Promise<unknown> }[] = [
  { name: "put", run: (store) => store.put({ ...base, content: "Dee labels the compost bins", tags: [] }) },
  { name: "delete", run: (store, held) => store.delete(held.cy.id) },
  { name: "restoreSnapshot", run: (store, held) => store.restoreSnapshot(held.bundle) },
  { name: "importPortableState", run: (store, held) => store.importPortableState(portable([{ ...held.cy, id: "mem_dee_new", content: "Dee labels the compost bins", tags: [] }])) },
  {
    name: "applyConsolidationWrite",
    run: (store, held) => {
      const { createdAt: _created, updatedAt: _updated, ...fresh } = { ...held.cy, id: "mem_dee_new", content: "Dee labels the compost bins" };
      return store.applyConsolidationWrite(fresh as never);
    }
  }
];

describe("L1B-4: the live-wins repair runs at the start of every locked step", () => {
  for (const step of STEPS) {
    it(`L1B-4-${step.name}: after a restore whose second step failed, a fresh store's ${step.name} leaves Bo live once and not parked, with one value-free entry`, async () => {
      const held = await liveAndParked();
      const fresh = held.open();
      await step.run(fresh, held);
      const reopened = held.open();
      expect(memoryParkedIds(reopened).has(held.bo.id), "Bo is not parked").toBe(false);
      expect(memoryParkedIds(reopened).has(held.ana.id), "Ana stays parked").toBe(true);
      const bo = (await reopened.list()).filter((record) => record.id === held.bo.id);
      expect(bo, "Bo is live once").toHaveLength(1);
      expect(await repairEntries(reopened)).toEqual([{ reason: "live_wins", count: 1 }]);
    });
  }

  it("L1B-4-erased: an id that is erased, live and parked loses both copies at a plain put, with one value-free entry and no canary in the log", async () => {
    const held = await liveAndParked();
    const document = JSON.parse(await readFile(held.file, "utf8")) as { operations: unknown[]; erased?: { id: string; at: string }[] };
    document.operations.push({ id: "op-crafted-bo", kind: "record.put", createdAt: "2030-01-01T00:00:00.000Z", memoryId: held.bo.id, after: held.bo });
    document.erased = [...(document.erased ?? []), { id: held.bo.id, at: "2030-01-01T00:00:00.000Z" }];
    await writeFile(held.file, `${JSON.stringify(document, null, 2)}\n`);
    await held.open().put({ ...base, content: "Dee labels the compost bins", tags: [] });
    const reopened = held.open();
    expect(await reopened.get(held.bo.id)).toBeUndefined();
    expect(memoryParkedIds(reopened).has(held.bo.id)).toBe(false);
    expect(await repairEntries(reopened)).toEqual([{ reason: "erased", count: 1 }]);
    expect(JSON.stringify(await reopened.listOperations())).not.toContain("ERASURE_CANARY_42");
    for (const name of await readdir(held.dir)) {
      if (name.includes(".tombstones.json")) continue; // Ana's parked copy is meant to be there
      expect(await readFile(path.join(held.dir, name), "utf8"), name).not.toContain("ERASURE_CANARY_42");
    }
  });
});

describe("L1B-4: a consolidation rollback is a locked step too", () => {
  it("L1B-4-rollback: a rollback of a batch that touched Bo, with Bo live (as the batch left it) and parked, repairs the duplicate and restores the before-image once", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-repair-every-step-"));
    dirs.push(dir);
    const file = path.join(dir, "memory.json");
    const open = () => new FileMemoryStore(file, { embedder: null, encryption: false });
    const store = open();
    const bo = await store.put({ ...base, content: BO, tags: ["Bo"] });
    const ana = await store.put({ ...base, content: ANA, tags: ["Ana"] });
    await store.tombstone(ana.id, { reason: "decay-eviction" }); // Ana stays parked, so the sidecar is rewritten (not removed) by the restore's second step
    const action = { id: "act_replay_0", kind: "replay_episode", phase: "mutate", priority: "high", label: "replay", detail: "", dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [], proposedMutation: { kind: "replay_record", recordId: bo.id, outputArtifactKinds: ["summary"] } };
    const plan = { id: "plan_bo", fingerprint: "fp_bo", generatedAt: "2030-01-01T00:00:00.000Z", sourceBundleId: "bundle_bo", sourceSnapshotId: "snapshot_bo", status: "ready", summary: {}, gates: [], rollback: {}, actions: [action] };
    const result = await applyFileMemoryConsolidationBatch(store, plan as never, [{ actionId: "act_replay_0", kind: "replay_record" as const, recordId: bo.id, transform: (current: Record) => ({ ...current, tags: [...current.tags, "replayed"] }) }]);
    await store.tombstone(bo.id, { reason: "decay-eviction" });
    inject.sidecarRename = 1;
    await expect(store.restore(bo.id)).rejects.toMatchObject({ code: "MEM_TOMBSTONE_RESTORE_PARTIAL" }); // Bo is live, as the batch left it, and parked
    inject.sidecarRename = 0;
    expect(memoryParkedIds(open()).has(bo.id)).toBe(true);
    await rollbackFileMemoryConsolidationBatch(open(), result);
    const reopened = open();
    expect(memoryParkedIds(reopened).has(bo.id)).toBe(false);
    expect((await reopened.list()).filter((record) => record.id === bo.id).map((record) => record.tags)).toEqual([["Bo"]]);
    expect(await repairEntries(reopened)).toEqual([{ reason: "live_wins", count: 1 }]);
  });
});
