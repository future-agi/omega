/**
 * A consolidation apply is several store writes. It must never leave the store half-applied: if the caller
 * aborts, or a write throws, part-way through, the pre-apply snapshot is restored and the receipt says so.
 * Run against the REAL stores (in-memory and file-backed) through a port over their snapshot API.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyConsolidation, rollbackConsolidation, type ConsolidationApplyPort } from "./memory-consolidation-apply.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryConsolidationAction, type MemoryConsolidationPlan } from "./stores/memory.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

type Store = InMemoryMemoryStore | FileMemoryStore;

function portFor(store: Store, hooks: { beforePut?: (n: number) => void; beforeDelete?: (n: number) => void } = {}): ConsolidationApplyPort & { puts: number; deletes: number; snapshots: number } {
  const port = {
    puts: 0,
    deletes: 0,
    snapshots: 0,
    takePriorBundle: (label: string) => {
      port.snapshots += 1;
      return store.exportSnapshot(label);
    },
    restoreFromBundle: async (bundle: Parameters<Store["restoreSnapshot"]>[0]) => {
      await store.restoreSnapshot(bundle);
    },
    putRecord: async (record: Parameters<ConsolidationApplyPort["putRecord"]>[0]) => {
      port.puts += 1;
      hooks.beforePut?.(port.puts);
      return store.applyConsolidationWrite(record);
    },
    deleteRecord: async (id: string) => {
      port.deletes += 1;
      hooks.beforeDelete?.(port.deletes);
      return store.delete(id);
    },
    listRecords: () => store.list()
  };
  return port;
}

const action = (id: string, mutation: NonNullable<MemoryConsolidationAction["proposedMutation"]>, kind: MemoryConsolidationAction["kind"], dependsOnActionIds: string[] = []): MemoryConsolidationAction => ({
  id, kind, phase: "mutate", priority: "high", label: id, detail: "", dependsOnActionIds,
  recordIds: [], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [], proposedMutation: mutation
});

function plan(actions: MemoryConsolidationAction[]): MemoryConsolidationPlan {
  return {
    id: "plan-abort", fingerprint: "fp", generatedAt: "2026-06-12T00:00:00.000Z", sourceBundleId: "b", sourceSnapshotId: "s",
    status: "ready", summary: {}, actions, gates: [], rollback: { bundleId: "rb", snapshotId: "rs" }
  };
}

async function seeded(kind: "memory" | "file"): Promise<{ store: Store; ids: string[] }> {
  let store: Store;
  if (kind === "memory") store = new InMemoryMemoryStore();
  else {
    const dir = await mkdtemp(join(tmpdir(), "omega-consol-"));
    dirs.push(dir);
    store = new FileMemoryStore(join(dir, "mem.json"));
  }
  const ids: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    ids.push((await store.put({ scope: "workspace", workspaceId: "w", kind: "working", content: `working note ${i}`, tags: ["t"], importance: 0.5 })).id);
  }
  return { store, ids };
}

const promote = (id: string) => action(`promote-${id}`, { kind: "promote_record_kind", recordId: id, fromKind: "working", toKind: "procedural", preserveProvenance: false }, "promote_procedural_memory");
const prune = (id: string, after: string[] = []) => action(`prune-${id}`, { kind: "prune_record", recordId: id, reason: "expired", preserveTombstone: false }, "prune_memory", after);

const state = async (store: Store) => JSON.stringify((await store.list()).map((r) => [r.id, r.kind, r.content, r.tags, r.metadata ?? null]));

for (const kind of ["memory", "file"] as const) {
  describe(`consolidation abort and failure (${kind} store)`, () => {
    it("a write that throws part-way restores the pre-apply state and the receipt says rolled_back", async () => {
      const { store, ids } = await seeded(kind);
      const before = await state(store);
      const port = portFor(store, { beforePut: (n) => { if (n === 2) throw new Error("disk full"); } });
      const receipt = await applyConsolidation({
        plan: plan([promote(ids[0]!), promote(ids[1]!), promote(ids[2]!), prune(ids[3]!)]),
        store: port, apply: true, now: "2026-06-12T12:00:00.000Z"
      });
      expect(receipt.outcome).toBe("rolled_back");
      expect(receipt.applied).toBe(false);
      expect(receipt.error).toMatch(/disk full/);
      expect(receipt.appliedActions.map((a) => a.id)).toEqual([]);
      expect(receipt.promotedRecordIds).toEqual([]);
      expect(await state(store)).toBe(before);
      expect(port.deletes).toBe(0); // it stopped at the failing write
    });

    it("an abort between actions restores the pre-apply state and applies nothing further", async () => {
      const { store, ids } = await seeded(kind);
      const before = await state(store);
      const controller = new AbortController();
      const port = portFor(store, { beforePut: (n) => { if (n === 2) controller.abort(new Error("operator stop")); } });
      const receipt = await applyConsolidation({
        plan: plan([promote(ids[0]!), promote(ids[1]!), promote(ids[2]!), prune(ids[3]!)]),
        store: port, apply: true, signal: controller.signal, now: "2026-06-12T12:00:00.000Z"
      });
      expect(receipt.outcome).toBe("rolled_back");
      expect(receipt.error).toMatch(/operator stop|aborted/i);
      expect(port.puts).toBe(2); // the third promote and the prune never ran
      expect(port.deletes).toBe(0);
      expect(await state(store)).toBe(before);
    });

    it("an already-aborted signal makes no snapshot and no write", async () => {
      const { store, ids } = await seeded(kind);
      const before = await state(store);
      const port = portFor(store);
      const controller = new AbortController();
      controller.abort();
      const receipt = await applyConsolidation({ plan: plan([promote(ids[0]!)]), store: port, apply: true, signal: controller.signal, now: "2026-06-12T12:00:00.000Z" });
      expect(receipt.outcome).toBe("rolled_back");
      expect(port.puts).toBe(0);
      expect(port.snapshots).toBe(0);
      expect((receipt as { rollbackBundle?: unknown }).rollbackBundle).toBeUndefined();
      expect(await state(store)).toBe(before);
    });

    it("a failed rollback is reported loudly with the original error, never swallowed", async () => {
      const { store, ids } = await seeded(kind);
      const port = portFor(store, { beforePut: () => { throw new Error("write failed"); } });
      port.restoreFromBundle = async () => { throw new Error("restore failed"); };
      await expect(
        applyConsolidation({ plan: plan([promote(ids[0]!)]), store: port, apply: true, now: "2026-06-12T12:00:00.000Z" })
      ).rejects.toThrow(/write failed[\s\S]*restore failed|restore failed[\s\S]*write failed/);
    });

    it("a clean apply still applies, and an explicit rollback afterwards restores byte-for-byte", async () => {
      const { store, ids } = await seeded(kind);
      const before = await state(store);
      const port = portFor(store);
      const receipt = await applyConsolidation({ plan: plan([promote(ids[0]!), prune(ids[3]!)]), store: port, apply: true, now: "2026-06-12T12:00:00.000Z" });
      expect(receipt.outcome).toBe("applied");
      expect((await store.list()).map((r) => r.id)).not.toContain(ids[3]);
      expect((await store.list()).find((r) => r.id === ids[0])?.kind).toBe("procedural");
      await rollbackConsolidation(receipt, port);
      expect(await state(store)).toBe(before);
    });

    it("a dependent action is never applied before the action it depends on, at any abort point (loop)", async () => {
      for (let abortAt = 1; abortAt <= 2; abortAt += 1) {
        const { store, ids } = await seeded(kind);
        const before = await state(store);
        const order: string[] = [];
        const controller = new AbortController();
        const port = portFor(store, {
          beforePut: (n) => { order.push(`put${n}`); if (n === abortAt) controller.abort(); },
          beforeDelete: (n) => order.push(`del${n}`)
        });
        const receipt = await applyConsolidation({
          plan: plan([prune(ids[3]!, [`promote-${ids[0]}`]), promote(ids[0]!), promote(ids[1]!)]),
          store: port, apply: true, signal: controller.signal, now: "2026-06-12T12:00:00.000Z"
        });
        expect(receipt.outcome).toBe("rolled_back");
        expect(order.indexOf("del1") === -1 || order.indexOf("put1") < order.indexOf("del1")).toBe(true);
        expect(await state(store)).toBe(before);
      }
    });
  });
}
