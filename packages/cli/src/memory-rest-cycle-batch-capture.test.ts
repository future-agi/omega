import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as core from "@omega/core";
import {
  FileMemoryStore,
  applyConsolidation,
  type ConsolidationApplyPort,
  type MemoryConsolidationAction,
  type MemoryConsolidationPlan,
  type MemoryConsolidationProposedMutation,
  type MemoryRecord
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileMemoryStoreConsolidationPort } from "./memory-rest-cycle-apply.js";
import { ownField } from "./own-fields.js";

const NOW = "2026-11-01T00:00:00.000Z";
let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-batch-capture-"));
  storePath = path.join(tmp, "memory.json");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

function note(content: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { content, scope: "workspace", workspaceId: "mem20b", kind: "working", importance: 0.3, tags: ["test"] };
}
function pending(id = "mem_capture_add"): MemoryRecord {
  return { ...note("The captured insertion payload."), id, createdAt: NOW, updatedAt: NOW };
}
function action(id: string, kind: MemoryConsolidationAction["kind"], proposedMutation: MemoryConsolidationProposedMutation): MemoryConsolidationAction {
  return {
    id, kind, phase: "mutate", priority: "high", label: id, detail: "",
    dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
    proposedMutation
  };
}
function plan(actions: readonly MemoryConsolidationAction[]): MemoryConsolidationPlan {
  return {
    id: "plan_mem20b_capture", fingerprint: "plan_fp_mem20b_capture", generatedAt: NOW,
    sourceBundleId: "bundle_src_mem20b", sourceSnapshotId: "snapshot_src_mem20b", status: "ready",
    summary: { description: "atomic capture controls" }, actions, gates: [],
    rollback: { bundleId: "bundle_rollback_mem20b", snapshotId: "snapshot_rollback_mem20b" }
  };
}
function addPlan(record: MemoryRecord): MemoryConsolidationPlan {
  return plan([action("add", "write_memory_record", { kind: "add_record", record, preserveProvenance: true })]);
}
function apply(proposed: MemoryConsolidationPlan, store: ConsolidationApplyPort) {
  return applyConsolidation({ plan: proposed, store, apply: true, now: NOW,
    idFactory: (prefix) => `${prefix}_mem20b_capture` });
}

// No new named imports: older bases can compile this file and fail a runtime capability probe.
// At r6 the helper exists, so the RED expectations below are behavioral, not import failures.
type RecordWrite = Omit<MemoryRecord, "createdAt" | "updatedAt">;
type TransformStep = {
  readonly actionId: string;
  readonly kind: "archive_record" | "promote_record_kind" | "replay_record";
  readonly recordId: string;
  readonly transform: (current: MemoryRecord) => RecordWrite;
};
type DirectStep = TransformStep
  | { readonly actionId: string; readonly kind: "prune_record"; readonly recordId: string }
  | { readonly actionId: string; readonly kind: "add_record"; readonly record: RecordWrite };
type DirectBatch = (store: FileMemoryStore, proposed: MemoryConsolidationPlan, steps: readonly DirectStep[]) => Promise<{
  readonly appliedActionIds: readonly string[];
  readonly archivedRecordIds: readonly string[];
  readonly prunedRecordIds: readonly string[];
  readonly addedRecordIds: readonly string[];
}>;
function directBatch(): DirectBatch {
  const batch = ownField(core, "applyFileMemoryConsolidationBatch");
  if (typeof batch !== "function") throw new Error("applyFileMemoryConsolidationBatch capability missing");
  return batch as DirectBatch;
}
interface StoreSeams {
  recordOperation(kind: string, input: unknown): void;
}
async function fixture() {
  const store = new FileMemoryStore(storePath);
  const seed = await store.put(note("Existing record must remain unchanged."));
  const port = fileMemoryStoreConsolidationPort(store);
  // Spies observe the real methods; no stub replaces batch execution or the locked mutation.
  const operation = vi.spyOn(store as unknown as StoreSeams, "recordOperation");
  const snapshot = vi.spyOn(port, "takePriorBundle");
  const restore = vi.spyOn(port, "restoreFromBundle");
  const storeSnapshot = vi.spyOn(store, "exportSnapshot");
  const storeRestore = vi.spyOn(store, "restoreSnapshot");
  const before = await readFile(storePath, "utf8");
  const operations = await store.listOperations();
  return { store, seed, port, operation, snapshot, restore, storeSnapshot, storeRestore, before, operations };
}
async function diskRecord(id: string): Promise<MemoryRecord | undefined> {
  return (await new FileMemoryStore(storePath).list()).find((record) => record.id === id);
}
async function requiredRecord(id: string): Promise<MemoryRecord> {
  const record = await diskRecord(id);
  if (record === undefined) throw new Error(`Missing fixture record ${id}`);
  return record;
}
async function unchanged(f: Awaited<ReturnType<typeof fixture>>, absentId: string) {
  expect(await readFile(storePath, "utf8")).toBe(f.before);
  expect(await diskRecord(absentId)).toBeUndefined();
  expect(await requiredRecord(f.seed.id)).toEqual(f.seed);
  expect(await new FileMemoryStore(storePath).listOperations()).toEqual(f.operations);
  // No snapshot.create or record operation was even staged before the refusal.
  expect(f.operation).not.toHaveBeenCalled();
  expect(f.snapshot).not.toHaveBeenCalled();
  expect(f.restore).not.toHaveBeenCalled();
  expect(f.storeSnapshot).not.toHaveBeenCalled();
  expect(f.storeRestore).not.toHaveBeenCalled();
}

const invalidValues = [
  { label: "NaN", value: Number.NaN },
  { label: "Infinity", value: Number.POSITIVE_INFINITY },
  { label: "undefined", value: undefined }
] as const;
function invalidMetadata(value: number | undefined): NonNullable<MemoryRecord["metadata"]> {
  // The undefined case deliberately enters through the runtime boundary; JSON metadata must not
  // silently drop its own nested key. NaN and Infinity already fit the static number type.
  return { nested: { samples: [0, { value }] } } as NonNullable<MemoryRecord["metadata"]>;
}

describe("atomic insertion capture preserves rejection before publication", () => {
  it.each(invalidValues)("rejects nested $label through applyConsolidation and the real file port", async ({ label, value }) => {
    const f = await fixture();
    const record = { ...pending(), metadata: invalidMetadata(value) };

    await expect(apply(addPlan(record), f.port)).rejects.toThrow(
      `metadata.nested.samples[1].value is ${label}`
    );

    await unchanged(f, record.id);
  });

  it.each(invalidValues)("rejects nested $label in a direct step after a valid absent-id plan", async ({ label, value }) => {
    const f = await fixture();
    const record = pending(); // This plan is valid: only the separately supplied step is poisoned.
    const payload = { ...record, metadata: invalidMetadata(value) };
    let payloadReads = 0;
    const step: DirectStep = {
      actionId: "add", kind: "add_record",
      get record() { payloadReads += 1; return payload; }
    };

    await expect(directBatch()(f.store, addPlan(record), [step])).rejects.toThrow(
      `metadata.nested.samples[1].value is ${label}`
    );

    expect(payloadReads).toBe(1); // Proves rejection reached direct-step capture, not plan capture.
    await unchanged(f, record.id);
  });

  it.each(["library", "direct"] as const)("inserts valid null/finite metadata and regenerates caller timestamps via %s", async (route) => {
    const f = await fixture();
    const metadata = { nested: { samples: [null, { value: 1.5 }, -2, 0], empty: null } };
    const record = { ...pending(), metadata };
    // The insert API deliberately ignores these fields. Validate the insertion-shaped record,
    // not these caller timestamps, even when runtime callers supply non-string values.
    Object.defineProperties(record, {
      createdAt: { value: Number.NaN, enumerable: true },
      updatedAt: { value: undefined, enumerable: true }
    });

    if (route === "library") {
      const receipt = await apply(addPlan(record), f.port);
      expect(receipt.outcome).toBe("applied");
      expect(receipt.appliedActions.map((item) => item.id)).toEqual(["add"]);
    } else {
      const result = await directBatch()(f.store, addPlan(record), [{ actionId: "add", kind: "add_record", record }]);
      expect(result.appliedActionIds).toEqual(["add"]);
      expect(result.addedRecordIds).toEqual([record.id]);
    }

    const inserted = await requiredRecord(record.id);
    expect(inserted.content).toBe(record.content);
    expect(inserted.tags).toEqual(record.tags);
    expect(ownField(inserted, "metadata")).toEqual(metadata);
    expect(inserted.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(inserted.updatedAt).toBe(inserted.createdAt);
    expect(inserted.createdAt).not.toBe(NOW);
    expect(f.operation.mock.calls.map(([kind]) => kind)).toEqual(["snapshot.create", "record.put"]);
    expect(f.snapshot).not.toHaveBeenCalled();
    expect(f.restore).not.toHaveBeenCalled();
    expect(f.storeRestore).not.toHaveBeenCalled();
  });
});

describe("direct batch descriptors are captured once", () => {
  it("captures an archive kind once and never turns its guarded action into a prune", async () => {
    const f = await fixture();
    const proposed = plan([action("archive", "archive_working_memory", {
      kind: "archive_record", recordId: f.seed.id, fromKind: "working", targetKind: "episodic", preserveProvenance: true
    })]);
    const reads = { kind: 0, actionId: 0, recordId: 0, transform: 0 };
    const transform = (current: MemoryRecord): RecordWrite => ({
      ...current, kind: "episodic",
      metadata: { ...ownField(current, "metadata"), _provenance: { fromKind: "working", archivedAt: NOW } }
    });
    const step: TransformStep = {
      kind: "archive_record",
      get actionId() { reads.actionId += 1; return "archive"; },
      get recordId() { reads.recordId += 1; return f.seed.id; },
      get transform() { reads.transform += 1; return transform; }
    };
    Object.defineProperty(step, "kind", {
      enumerable: true,
      get() { reads.kind += 1; return reads.kind <= 3 ? "archive_record" : "prune_record"; }
    });

    const result = await directBatch()(f.store, proposed, [step]);

    expect(reads.kind).toBe(1); // r6 reads four times and chooses prune on its fourth read.
    expect(reads).toEqual({ kind: 1, actionId: 1, recordId: 1, transform: 1 });
    const archived = await requiredRecord(f.seed.id);
    expect(ownField(archived, "kind")).toBe("episodic");
    expect(ownField(archived, "metadata")).toEqual({ _provenance: { fromKind: "working", archivedAt: NOW } });
    expect(archived.content).toBe(f.seed.content);
    expect(archived.createdAt).toBe(f.seed.createdAt);
    expect(result.appliedActionIds).toEqual(["archive"]);
    expect(result.archivedRecordIds).toEqual([f.seed.id]);
    expect(result.prunedRecordIds).toEqual([]);
    expect(f.operation.mock.calls.map(([kind]) => kind)).toEqual(["snapshot.create", "record.consolidate"]);
    expect((await new FileMemoryStore(storePath).listOperations()).some((item) => item.kind === "record.delete")).toBe(false);
    expect(f.restore).not.toHaveBeenCalled();
  });

  it("uses the same first step record for both the guarded id and inserted payload", async () => {
    const f = await fixture();
    const record = { ...pending(), metadata: { selected: "first" } };
    const redirected = { ...pending("mem_capture_redirected"), content: "Never insert this second payload.", metadata: { selected: "second" } };
    let payloadReads = 0;
    const step: DirectStep = {
      actionId: "add", kind: "add_record",
      get record() { payloadReads += 1; return payloadReads === 1 ? record : redirected; }
    };

    const result = await directBatch()(f.store, addPlan(record), [step]);

    expect(payloadReads).toBe(1); // r6 checks the first id but captures the second payload.
    expect(result.addedRecordIds).toEqual([record.id]);
    const inserted = await requiredRecord(record.id);
    expect(inserted.content).toBe(record.content);
    expect(ownField(inserted, "metadata")).toEqual({ selected: "first" });
    expect(await diskRecord(redirected.id)).toBeUndefined();
    expect(f.operation.mock.calls.map(([kind]) => kind)).toEqual(["snapshot.create", "record.put"]);
  });

  it("reads an add payload id once instead of checking one getter value and copying another", async () => {
    const f = await fixture();
    const record = pending();
    let idReads = 0;
    const payload: RecordWrite = {
      ...note(record.content),
      get id() { idReads += 1; return idReads === 1 ? record.id : "mem_capture_second_id"; }
    };

    const result = await directBatch()(f.store, addPlan(record), [{ actionId: "add", kind: "add_record", record: payload }]);

    expect(idReads).toBe(1); // r6 rereads id while spreading the payload, even though it overwrites it.
    expect(result.addedRecordIds).toEqual([record.id]);
    expect((await requiredRecord(record.id)).content).toBe(record.content);
    expect(await diskRecord("mem_capture_second_id")).toBeUndefined();
  });

  it("rejects a mismatching first payload id even if a later getter read would match the plan", async () => {
    const f = await fixture();
    const record = pending();
    const wrong = pending("mem_capture_wrong_id");
    let payloadReads = 0;
    const step: DirectStep = {
      actionId: "add", kind: "add_record",
      get record() { payloadReads += 1; return payloadReads === 1 ? wrong : record; }
    };

    await expect(directBatch()(f.store, addPlan(record), [step])).rejects.toThrow(
      "A consolidation step must target the same record and mutation as its guarded action."
    );

    expect(payloadReads).toBe(1);
    await unchanged(f, record.id);
    expect(await diskRecord(wrong.id)).toBeUndefined();
  });
});
