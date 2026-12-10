import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryEmbedder } from "./embedding.js";
import {
  FileMemoryStore,
  applyFileMemoryConsolidationBatch,
  type MemoryConsolidationAction,
  type MemoryConsolidationBatchResult,
  type MemoryConsolidationPlan,
  type MemoryConsolidationProposedMutation
} from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// Low-entropy, authoritative local vectors. Only the post-adoption stamp is held;
// flush, adoption, import, search and both cache publishers remain real.
function vector(text: string): number[] {
  return [Number(text.includes("kiwi")), Number(text.includes("mango")), Number(text.includes("pear"))];
}
const embedder: MemoryEmbedder = {
  embed(text, kind) { return kind === "query" ? [1, 1, 1] : vector(text); },
  async embedMany(texts, kind) {
    return texts.map((text) => ({ vector: kind === "query" ? [1, 1, 1] : vector(text) }));
  }
};
function input(tag: string) {
  return {
    scope: "workspace" as const, workspaceId: "zz-batch-cache", kind: "working" as const,
    content: "orchard ledger", tags: [tag], importance: 0.5, metadata: { gist: `${tag} summary` }
  };
}
function query(): MemoryQuery {
  return {
    text: "orchard", workspaceId: "zz-batch-cache", scopes: ["workspace"], limit: 20,
    retrieval: { mode: "hybrid", gistRescue: true }
  };
}
function internals(store: FileMemoryStore) {
  return store as unknown as {
    records: Map<string, MemoryRecord>;
    embeddingIndex: Map<string, number[]>;
    gistEmbeddingIndex: Map<string, number[]>;
    stampForContents(contents: string | undefined): Promise<string | undefined>;
  };
}
type CachedVectors = { embedding: number[]; gist: number[] };
function warmVectors(store: FileMemoryStore, id: string, tag: string): CachedVectors {
  const embedding = internals(store).embeddingIndex.get(id);
  const gist = internals(store).gistEmbeddingIndex.get(id);
  // Nonempty value premises prevent an absent/never-cache implementation passing identity checks.
  expect(embedding).toEqual(vector(tag));
  expect(gist).toEqual(vector(tag));
  return { embedding: embedding!, gist: gist! };
}
function expectSameVectors(store: FileMemoryStore, id: string, held: CachedVectors) {
  expect(internals(store).embeddingIndex.get(id)).toBe(held.embedding);
  expect(internals(store).gistEmbeddingIndex.get(id)).toBe(held.gist);
}
function expectGone(store: FileMemoryStore, id: string) {
  expect(internals(store).embeddingIndex.has(id)).toBe(false);
  expect(internals(store).gistEmbeddingIndex.has(id)).toBe(false);
}
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-batch-cache-"));
  dirs.push(dir);
  const store = new FileMemoryStore(path.join(dir, "store.json"), { embedder, lexical: true, selector: null });
  const old = await store.put(input("kiwi"));
  const neighbor = await store.put(input("pear"));
  expect((await store.search(query())).map((hit) => hit.record.id)).toContain(old.id);
  const oldVectors = warmVectors(store, old.id, "kiwi");
  const neighborVectors = warmVectors(store, neighbor.id, "pear");
  return { store, old, neighbor, oldVectors, neighborVectors };
}
function planFor(
  record: MemoryRecord,
  proposedMutation: MemoryConsolidationProposedMutation,
  kind: MemoryConsolidationAction["kind"]
): MemoryConsolidationPlan {
  return {
    id: "plan-a", fingerprint: "fixture", generatedAt: "2030-01-01T00:00:00Z",
    sourceBundleId: "bundle-a", sourceSnapshotId: "snapshot-a", status: "ready", summary: {},
    actions: [{
      id: "action-a", kind, phase: "mutate", priority: "high", label: "batch cache", detail: "",
      dependsOnActionIds: [], recordIds: [record.id], blockIds: [], linkIds: [], evidenceRefs: [],
      suggestedArtifactKinds: [], proposedMutation
    }],
    gates: [], rollback: {}
  };
}
function prunePlan(record: MemoryRecord): MemoryConsolidationPlan {
  return planFor(record, {
    kind: "prune_record", recordId: record.id, reason: "duplicate", preserveTombstone: true
  }, "prune_memory");
}
async function atAdoptionStamp(
  store: FileMemoryStore,
  begin: () => Promise<MemoryConsolidationBatchResult>,
  whileHeld: () => Promise<void>
): Promise<MemoryConsolidationBatchResult> {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const state = internals(store);
  const original = state.stampForContents.bind(store);
  vi.spyOn(state, "stampForContents").mockImplementationOnce(async (contents) => {
    enter();
    await released;
    return original(contents);
  });
  const pending = begin();
  try {
    await Promise.race([
      entered,
      pending.then(() => { throw new Error("batch completed without entering its adoption stamp barrier"); })
    ]);
    await whileHeld();
  } finally {
    release();
    await pending;
  }
  return pending;
}

describe("file consolidation batch cache preservation", () => {
  it("keeps both exact vector fills for the adopted transformed generation after the batch returns", async () => {
    const { store, old, neighbor, oldVectors, neighborVectors } = await fixture();
    const plan = planFor(old, {
      kind: "promote_record_kind", recordId: old.id, fromKind: "working", toKind: "semantic", preserveProvenance: true
    }, "promote_semantic_memory");
    let live!: CachedVectors;
    const result = await atAdoptionStamp(store, () => applyFileMemoryConsolidationBatch(store, plan, [{
      actionId: "action-a", kind: "promote_record_kind", recordId: old.id,
      transform: (current) => ({ ...current, kind: "semantic", tags: ["mango"], metadata: { gist: "mango summary" } })
    }]), async () => {
      // Inspect adoption directly, BEFORE any search/load could perform corrective invalidation.
      expect(internals(store).records.get(old.id)?.kind).toBe("semantic");
      expect(internals(store).records.get(old.id)?.tags).toEqual(["mango"]);
      expectGone(store, old.id);
      expectSameVectors(store, neighbor.id, neighborVectors);
      const hits = await store.search(query());
      expect(hits.find((hit) => hit.record.id === old.id)?.record.tags).toEqual(["mango"]);
      live = warmVectors(store, old.id, "mango");
      expect(live.embedding).not.toBe(oldVectors.embedding);
      expect(live.gist).not.toBe(oldVectors.gist);
    });
    // No cleanup/refill search between batch completion and these identity assertions.
    expectSameVectors(store, old.id, live);
    expectSameVectors(store, neighbor.id, neighborVectors);
    expect(result.appliedActionIds).toEqual(["action-a"]);
    expect(result.promotedRecordIds).toEqual([old.id]);
    expect(internals(store).records.get(old.id)?.tags).toEqual(["mango"]);
  });

  it("keeps a newer same-id replacement's exact vector fills after the older prune batch returns", async () => {
    const { store, old, neighbor, oldVectors, neighborVectors } = await fixture();
    let live!: CachedVectors;
    const result = await atAdoptionStamp(store, () => applyFileMemoryConsolidationBatch(store, prunePlan(old), [{
      actionId: "action-a", kind: "prune_record", recordId: old.id
    }]), async () => {
      expect(internals(store).records.has(old.id)).toBe(false);
      expectGone(store, old.id);
      expectSameVectors(store, neighbor.id, neighborVectors);
      await store.importPortableState({
        records: [{ ...old, kind: "semantic", tags: ["mango"], metadata: { gist: "mango summary" } }],
        blocks: [], links: [], operations: []
      });
      expect(internals(store).records.get(old.id)?.tags).toEqual(["mango"]);
      expectGone(store, old.id);
      const hits = await store.search(query());
      expect(hits.find((hit) => hit.record.id === old.id)?.record.tags).toEqual(["mango"]);
      live = warmVectors(store, old.id, "mango");
      expect(live.embedding).not.toBe(oldVectors.embedding);
      expect(live.gist).not.toBe(oldVectors.gist);
    });
    expectSameVectors(store, old.id, live);
    expectSameVectors(store, neighbor.id, neighborVectors);
    expect(result.appliedActionIds).toEqual(["action-a"]);
    expect(result.prunedRecordIds).toEqual([old.id]);
    expect(internals(store).records.get(old.id)?.tags).toEqual(["mango"]);
  });

  it("keeps both exact fills for a batch-added record without evicting untouched warm records", async () => {
    const { store, old, neighbor, oldVectors, neighborVectors } = await fixture();
    const added: MemoryRecord = {
      ...input("mango"), kind: "semantic", id: "record-added", createdAt: "2030-01-01T00:00:00Z", updatedAt: "2030-01-01T00:00:00Z"
    };
    const plan = planFor(added, { kind: "add_record", record: added, preserveProvenance: true }, "promote_semantic_memory");
    expect(internals(store).records.has(added.id)).toBe(false);
    let live!: CachedVectors;
    const result = await atAdoptionStamp(store, () => applyFileMemoryConsolidationBatch(store, plan, [{
      actionId: "action-a", kind: "add_record", record: added
    }]), async () => {
      expect(internals(store).records.get(added.id)?.tags).toEqual(["mango"]);
      expectGone(store, added.id);
      expectSameVectors(store, old.id, oldVectors);
      expectSameVectors(store, neighbor.id, neighborVectors);
      expect((await store.search(query())).map((hit) => hit.record.id)).toContain(added.id);
      live = warmVectors(store, added.id, "mango");
    });
    expectSameVectors(store, added.id, live);
    expectSameVectors(store, old.id, oldVectors);
    expectSameVectors(store, neighbor.id, neighborVectors);
    expect(result.appliedActionIds).toEqual(["action-a"]);
    expect(result.addedRecordIds).toEqual([added.id]);
  });

  it("evicts a warm pruned record at adoption and leaves it absent after completion without a replacement", async () => {
    const { store, old, neighbor, neighborVectors } = await fixture();
    const result = await atAdoptionStamp(store, () => applyFileMemoryConsolidationBatch(store, prunePlan(old), [{
      actionId: "action-a", kind: "prune_record", recordId: old.id
    }]), async () => {
      expect(internals(store).records.has(old.id)).toBe(false);
      expectGone(store, old.id);
      expectSameVectors(store, neighbor.id, neighborVectors);
    });
    expect(internals(store).records.has(old.id)).toBe(false);
    expectGone(store, old.id);
    expectSameVectors(store, neighbor.id, neighborVectors);
    expect(result.appliedActionIds).toEqual(["action-a"]);
    expect(result.prunedRecordIds).toEqual([old.id]);
  });
});
