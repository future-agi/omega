import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as core from "@omega/core";
import {
  FileMemoryStore, applyConsolidation,
  type ConsolidationApplyPort, type MemoryConsolidationPlan, type MemoryRecord
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileMemoryStoreConsolidationPort } from "./memory-rest-cycle-apply.js";
import { ownField } from "./own-fields.js";

const NOW = "2000-01-01T00:00:00.000Z";
let directory: string;
let storePath: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "omega-insert-metadata-"));
  storePath = path.join(directory, "memory.json");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function pending(): MemoryRecord {
  return { id: "mem_insert_metadata", scope: "workspace", workspaceId: "mem20b", kind: "working",
    content: "Only caller-declared metadata belongs to this insertion.", importance: 0.3, tags: ["regression"],
    createdAt: NOW, updatedAt: NOW };
}
function plan(record: MemoryRecord): MemoryConsolidationPlan {
  return { id: "plan_insert_metadata", fingerprint: "fp_insert_metadata", generatedAt: NOW,
    sourceBundleId: "bundle_insert_source", sourceSnapshotId: "snapshot_insert_source", status: "ready",
    summary: { description: "Insertion metadata boundary" }, gates: [],
    rollback: { bundleId: "bundle_insert_source", snapshotId: "snapshot_insert_source" },
    actions: [{ id: "add", kind: "write_memory_record", phase: "mutate", priority: "high", label: "Insert", detail: "",
      dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
      proposedMutation: { kind: "add_record", record, preserveProvenance: true } }] };
}
function capture(input: MemoryConsolidationPlan): MemoryConsolidationPlan {
  const helper = ownField(core, "captureConsolidationBatchPlan");
  if (typeof helper !== "function") throw new Error("captureConsolidationBatchPlan capability missing");
  return (helper as (input: MemoryConsolidationPlan) => MemoryConsolidationPlan)(input);
}
type InsertStep = { readonly actionId: string; readonly kind: "add_record"; readonly record: MemoryRecord };
type DirectResult = { readonly appliedActionIds: readonly string[]; readonly addedRecordIds: readonly string[] };
function direct(store: FileMemoryStore, input: MemoryConsolidationPlan, step: InsertStep): Promise<DirectResult> {
  const helper = ownField(core, "applyFileMemoryConsolidationBatch");
  if (typeof helper !== "function") throw new Error("applyFileMemoryConsolidationBatch capability missing");
  return (helper as (store: FileMemoryStore, input: MemoryConsolidationPlan, steps: readonly InsertStep[]) => Promise<DirectResult>)(store, input, [step]);
}
function apply(input: MemoryConsolidationPlan, store: ConsolidationApplyPort) {
  return applyConsolidation({ plan: input, store, apply: true, now: NOW, idFactory: (prefix) => `${prefix}_insert_metadata` });
}
function inserted(input: MemoryConsolidationPlan): MemoryRecord {
  const mutation = ownField(input.actions[0]!, "proposedMutation");
  if (mutation?.kind !== "add_record") throw new Error("Expected a captured insertion");
  return mutation.record;
}
// No await or framework call while polluted; restoration also covers a synchronous refusal.
function withMetadata<T>(descriptor: PropertyDescriptor, work: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "metadata");
  try {
    Object.defineProperty(Object.prototype, "metadata", { ...descriptor, configurable: true });
    return work();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, "metadata");
    else Object.defineProperty(Object.prototype, "metadata", previous);
  }
}
interface StoreSeams { recordOperation(kind: string, input: unknown): void }
async function fixture() {
  const store = new FileMemoryStore(storePath);
  await store.put({ content: "Untouched seed", scope: "workspace", workspaceId: "mem20b", tags: [], importance: 0.1 });
  const port = fileMemoryStoreConsolidationPort(store);
  const before = await readFile(storePath, "utf8");
  const operations = await store.listOperations();
  const operation = vi.spyOn(store as unknown as StoreSeams, "recordOperation");
  const snapshot = vi.spyOn(port, "takePriorBundle");
  const restore = vi.spyOn(port, "restoreFromBundle");
  return { store, port, before, operations, operation, snapshot, restore };
}
async function committed(f: Awaited<ReturnType<typeof fixture>>, expected: MemoryRecord["metadata"]) {
  const disk = new FileMemoryStore(storePath);
  const saved = (await disk.list()).find((record) => record.id === pending().id);
  expect(saved).toBeDefined();
  if (saved === undefined) throw new Error("Real insertion did not commit");
  expect(saved.content).toBe(pending().content);
  expect(ownField(saved, "metadata")).toEqual(expected);
  expect(saved.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(saved.updatedAt).toBe(saved.createdAt);
  expect(saved.createdAt).not.toBe(NOW);
  const operations = (await disk.listOperations()).slice(f.operations.length);
  expect(operations.map((item) => item.kind)).toEqual(["snapshot.create", "record.put"]);
  expect(ownField(operations[1]!.after!, "metadata")).toEqual(expected);
  expect(f.operation.mock.calls.map(([kind]) => kind)).toEqual(["snapshot.create", "record.put"]);
  expect(f.snapshot).not.toHaveBeenCalled();
  expect(f.restore).not.toHaveBeenCalled();
  return { saved, operations };
}
async function unchanged(f: Awaited<ReturnType<typeof fixture>>) {
  expect(await readFile(storePath, "utf8")).toBe(f.before);
  expect(await new FileMemoryStore(storePath).listOperations()).toEqual(f.operations);
  expect(f.operation).not.toHaveBeenCalled();
  expect(f.snapshot).not.toHaveBeenCalled();
  expect(f.restore).not.toHaveBeenCalled();
}

describe("insertion metadata never comes from Object.prototype", () => {
  it("captures under pollution, restores it, and then really applies without durable injection", async () => {
    const f = await fixture();
    const input = plan(pending());
    const captured = withMetadata({ value: { injected: "Object.prototype" }, writable: true }, () => capture(input));
    const receipt = await apply(captured, f.port);
    expect(receipt.outcome).toBe("applied");
    expect(receipt.appliedActions.map((item) => item.id)).toEqual(["add"]);
    expect(ownField(inserted(captured), "metadata")).toBeUndefined();
    const persisted = await committed(f, undefined);
    for (const value of [captured, receipt, persisted, await readFile(storePath, "utf8")]) {
      expect(JSON.stringify(value)).not.toContain("Object.prototype");
      expect(JSON.stringify(value)).not.toContain('"injected"');
    }
  });

  it("reaches the separately supplied direct step, not a polluted plan recapture", async () => {
    const f = await fixture();
    // Own metadata on the valid pre-captured plan shadows pollution even on r9.
    const validPlan = capture(plan({ ...pending(), metadata: {} }));
    const payload = pending();
    let reads = 0;
    const step: InsertStep = { actionId: "add", kind: "add_record", get record() { reads += 1; return payload; } };
    const resultPromise = withMetadata({ value: { injected: "Object.prototype" }, writable: true }, () => direct(f.store, validPlan, step));
    const result = await resultPromise;
    expect(reads).toBe(1);
    expect(result.appliedActionIds).toEqual(["add"]);
    expect(result.addedRecordIds).toEqual([payload.id]);
    const persisted = await committed(f, undefined);
    expect(JSON.stringify({ result, persisted })).not.toContain("Object.prototype");
  });

  it.each(["plan", "direct"] as const)("never invokes a throwing Object.prototype.metadata getter via %s", async (route) => {
    const f = await fixture();
    const input = route === "direct" ? capture(plan({ ...pending(), metadata: {} })) : plan(pending());
    let reads = 0;
    let payloadReads = 0;
    const step: InsertStep = { actionId: "add", kind: "add_record", get record() { payloadReads += 1; return pending(); } };
    const output = withMetadata({ get() { reads += 1; throw new Error("OBJECT_PROTOTYPE_METADATA_MUST_NOT_RUN"); } },
      () => route === "plan" ? capture(input) : direct(f.store, input, step));
    if (route === "plan") {
      const receipt = await apply(output as MemoryConsolidationPlan, f.port);
      expect(receipt.outcome).toBe("applied");
    } else {
      expect((await (output as Promise<DirectResult>)).addedRecordIds).toEqual([pending().id]);
      expect(payloadReads).toBe(1);
    }
    expect(reads).toBe(0);
    await committed(f, undefined);
  });
});

describe("declared insertion metadata positive and refusal controls", () => {
  it.each(["own", "prototype"] as const)("captures a legitimate %s metadata getter once before an async observer changes it", async (placement) => {
    const f = await fixture();
    const metadata = { nested: { samples: [null, 1.5, -2, 0], value: "captured" } };
    const expected = JSON.parse(JSON.stringify(metadata)) as typeof metadata;
    const record = pending();
    let reads = 0;
    const holder = placement === "own" ? record : Object.create(Object.prototype) as object;
    Object.defineProperty(holder, "metadata", { enumerable: placement === "own", configurable: true,
      get() { reads += 1; return reads === 1 ? metadata : { unexpectedSecondRead: true }; } });
    if (placement === "prototype") Object.setPrototypeOf(record, holder);
    Object.defineProperties(record, {
      createdAt: { value: Number.NaN, enumerable: true }, updatedAt: { value: undefined, enumerable: true }
    });
    // Count THIS capture, not the earlier legitimate apply readiness gates.
    const captured = capture(plan(record));
    expect(reads).toBe(1);
    expect(ownField(inserted(captured), "metadata")).toEqual(expected);
    const list = f.port.listRecords.bind(f.port);
    let observed = false;
    f.port.listRecords = async (scope) => {
      const records = await list(scope);
      observed = true;
      metadata.nested.samples.push(999);
      metadata.nested.value = "after capture";
      return records;
    };
    const receipt = await apply(captured, f.port);
    expect(observed).toBe(true);
    expect(receipt.outcome).toBe("applied");
    expect(receipt.sourceBundleId).toBe("bundle_insert_source");
    expect(receipt.sourceSnapshotId).toBe("snapshot_insert_source");
    expect(reads).toBe(1);
    await committed(f, expected);
    expect(ownField(inserted(captured), "metadata")).toEqual(expected);
  });

  it("allows explicit top-level undefined metadata without manufacturing persistent keys", async () => {
    const f = await fixture();
    const receipt = await apply(plan({ ...pending(), metadata: undefined } as unknown as MemoryRecord), f.port);
    expect(receipt.outcome).toBe("applied");
    const { saved } = await committed(f, undefined);
    expect(Object.hasOwn(JSON.parse(JSON.stringify(saved)) as object, "metadata")).toBe(false);
  });

  it.each([
    { label: "NaN", value: Number.NaN }, { label: "Infinity", value: Number.POSITIVE_INFINITY },
    { label: "-Infinity", value: Number.NEGATIVE_INFINITY }, { label: "undefined", value: undefined }
  ])("refuses declared nested $label before any snapshot or record operation", async ({ label, value }) => {
    const f = await fixture();
    const validPlan = capture(plan({ ...pending(), metadata: {} }));
    const payload = { ...pending(), metadata: { nested: { value } } } as MemoryRecord;
    let reads = 0;
    const step: InsertStep = { actionId: "add", kind: "add_record", get record() { reads += 1; return payload; } };
    await expect(direct(f.store, validPlan, step)).rejects.toThrow(`metadata.nested.value is ${label}`);
    expect(reads).toBe(1);
    await unchanged(f);
  });
});
