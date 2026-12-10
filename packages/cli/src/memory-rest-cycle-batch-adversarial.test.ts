import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as core from "@omega/core";
import { FileMemoryStore, applyConsolidation, type MemoryConsolidationPlan, type MemoryRecord } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileMemoryStoreConsolidationPort } from "./memory-rest-cycle-apply.js";
import { ownField } from "./own-fields.js";

// Fixed xorshift32 seeds; category selection is exhaustive, never probabilistic. Randomness changes
// finite leaves/labels only. 2 seeds x 27 cases, with just 7 real-store cases per seed plus one direct
// descriptor case. No dependencies, provider, wall-clock fixture choices or unbounded search/shrink.
const SEEDS = [0x20b1707, 0x5eed0010] as const;
const NOW = "2000-01-01T00:00:00.000Z";
function random(seed: number) {
  let state = seed >>> 0;
  return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 0x100000000; };
}
const categories = [
  "plain", "prototype-fields", "class-fields", "own-getters", "changing-getters", "throwing-getter",
  "null-object", "null-array", "transparent-proxy", "lying-get-proxy", "nan", "positive-infinity",
  "negative-infinity", "negative-zero", "symbol-key", "symbol-value", "frozen", "sealed", "array-like-json",
  "array-like-tags", "unknown-enumerable", "unknown-nonenumerable", "nested-undefined", "prototype-getter",
  "map-value", "set-value", "own-toJSON"
] as const;
type Category = typeof categories[number];
const runtimeCategories = new Set<Category>([
  "prototype-fields", "null-array", "lying-get-proxy", "negative-zero", "nan", "symbol-key", "throwing-getter"
]);
interface Generated {
  label: string;
  category: Category;
  plan: MemoryConsolidationPlan;
  record: MemoryRecord;
  expected: Record<string, unknown>;
  expectedError?: string | undefined;
  reads: Map<string, number>;
  counted: string[];
  prototypeReads: { count: number };
}
function pending(id: string, value: number): MemoryRecord {
  return { id, scope: "workspace", workspaceId: "mem20b", kind: "working", content: `Seeded ${id}`,
    tags: ["property", String(value)], importance: 0.3, createdAt: NOW, updatedAt: NOW,
    metadata: { nested: { value, samples: [null, value, [1, 2]] } } };
}
function plan(record: MemoryRecord): MemoryConsolidationPlan {
  return { id: "plan_adversarial", fingerprint: "fp_adversarial", generatedAt: NOW,
    sourceBundleId: "bundle_adversarial", sourceSnapshotId: "snapshot_adversarial", status: "ready",
    summary: { samples: [null, { finite: 1.5 }, [1, 2]] }, gates: [],
    rollback: { bundleId: "bundle_adversarial", snapshotId: "snapshot_adversarial" },
    actions: [{ id: "add", kind: "write_memory_record", phase: "mutate", priority: "high", label: "Add", detail: "Seeded input",
      dependsOnActionIds: [], recordIds: [], blockIds: [], linkIds: [], evidenceRefs: ["review:seeded"], suggestedArtifactKinds: [],
      proposedMutation: { kind: "add_record", record, preserveProvenance: true } }] };
}
function capture(input: MemoryConsolidationPlan): MemoryConsolidationPlan {
  const helper = ownField(core, "captureConsolidationBatchPlan");
  if (typeof helper !== "function") throw new Error("captureConsolidationBatchPlan capability missing");
  return (helper as (input: MemoryConsolidationPlan) => MemoryConsolidationPlan)(input);
}
function capturedRecord(input: MemoryConsolidationPlan): MemoryRecord {
  const mutation = ownField(input.actions[0]!, "proposedMutation");
  if (mutation?.kind !== "add_record") throw new Error("Expected stable checked add_record kind");
  return mutation.record;
}
function bump(reads: Map<string, number>, key: string): number {
  const count = (reads.get(key) ?? 0) + 1;
  reads.set(key, count);
  return count;
}
// Descriptor-only setup never evaluates the getters it installs. Fields behind a class or an
// Object.create prototype are intentional declarations, unlike Object.prototype pollution.
function accessors<T extends object>(value: T, prefix: string, placement: "own" | "prototype" | "class",
  reads: Map<string, number>, counted: string[], changing = false): T {
  class Declared {}
  const holder = placement === "class" ? Declared.prototype : Object.create(null) as object;
  for (const key of Object.keys(value)) {
    const initial = ownField(value, key);
    const label = `${prefix}.${key}`;
    counted.push(label);
    Object.defineProperty(holder, key, { enumerable: placement === "own", configurable: true,
      get() {
        const count = bump(reads, label);
        if (changing && count > 1) {
          if (key === "id") return "redirected_id";
          if (prefix === "mutation" && key === "kind") return "prune_record";
          if (key === "metadata") return { redirected: true };
        }
        return initial;
      } });
  }
  return (placement === "class" ? new Declared() : placement === "prototype" ? Object.create(holder) : holder) as T;
}
function mutateRecord(input: MemoryRecord, changes: Record<string, unknown>): MemoryRecord {
  return Object.assign({}, input, changes) as MemoryRecord;
}
function generate(seed: number): Generated[] {
  const next = random(seed);
  return categories.map((category, iteration) => {
    const value = Math.floor(next() * 1000) / 8;
    const label = `seed=0x${seed.toString(16)} iteration=${iteration} category=${category}`;
    let record = pending(`mem_seed_${seed}_${iteration}`, value);
    const reads = new Map<string, number>();
    const counted: string[] = [];
    const prototypeReads = { count: 0 };
    let expectedError: string | undefined;
    const expected: Record<string, unknown> = { metadata: record.metadata };
    switch (category) {
      case "null-object":
        record = Object.assign(Object.create(null) as MemoryRecord, record);
        record = mutateRecord(record, { metadata: Object.assign(Object.create(null) as object, { nested: { value } }) });
        Object.setPrototypeOf(record, null);
        expected.metadata = record.metadata;
        break;
      case "null-array": {
        const samples = Object.setPrototypeOf([null, value, [1, 2]], null) as unknown[];
        const tags = Object.setPrototypeOf(["property", String(value)], null) as string[];
        record = mutateRecord(record, { tags, metadata: { samples } });
        expected.metadata = { samples: [null, value, [1, 2]] };
        break;
      }
      case "nan": case "positive-infinity": case "negative-infinity": case "nested-undefined": case "symbol-value": {
        const invalid: unknown = category === "nan" ? Number.NaN : category === "positive-infinity" ? Infinity
          : category === "negative-infinity" ? -Infinity : category === "symbol-value" ? Symbol("value") : undefined;
        record = mutateRecord(record, { metadata: { nested: { value: invalid } } });
        expectedError = `metadata.nested.value is ${category === "symbol-value" ? "a symbol" : String(invalid)}`;
        break;
      }
      case "negative-zero":
        record = mutateRecord(record, { metadata: { nested: { value: -0, samples: [-0, null, value] } } });
        expected.metadata = record.metadata;
        break;
      case "symbol-key":
        record = mutateRecord(record, { metadata: { nested: { [Symbol("hidden-value")]: value, value } } });
        expectedError = "symbol-keyed property, which JSON drops";
        break;
      case "frozen": Object.freeze(record.metadata); Object.freeze(record.tags); Object.freeze(record); break;
      case "sealed": Object.seal(record.metadata); Object.seal(record.tags); Object.seal(record); break;
      case "array-like-json":
        record = mutateRecord(record, { metadata: { nested: { 0: value, 1: null, length: 2 } } });
        expected.metadata = record.metadata;
        break;
      case "array-like-tags":
        record = mutateRecord(record, { tags: { 0: "property", length: 1 } });
        expectedError = "not iterable";
        break;
      case "unknown-enumerable":
        record = mutateRecord(record, { extension: { value, samples: [null, value] } });
        expected.extension = { value, samples: [null, value] };
        break;
      case "unknown-nonenumerable":
        Object.defineProperty(record, "extension", { value: Number.NaN, enumerable: false });
        break;
      case "throwing-getter":
        Object.defineProperty(record, "metadata", { enumerable: true, get() { bump(reads, "throwing.metadata"); throw new Error("DECLARED_METADATA_GETTER_FAILURE"); } });
        expectedError = "DECLARED_METADATA_GETTER_FAILURE";
        break;
      case "prototype-getter": {
        const { metadata: _metadata, ...absent } = record;
        record = absent as MemoryRecord;
        expected.metadata = undefined;
        break;
      }
      case "map-value": case "set-value": case "own-toJSON": {
        const invalid = category === "map-value" ? new Map([["value", value]]) : category === "set-value" ? new Set([value])
          : { value, toJSON() { return { value: null }; } };
        record = mutateRecord(record, { metadata: { nested: invalid } });
        expectedError = category === "map-value" ? "metadata.nested is a Map" : category === "set-value"
          ? "metadata.nested is a Set" : "metadata.nested defines toJSON";
        break;
      }
      default: break;
    }
    let proposed = plan(record);
    if (["prototype-fields", "class-fields", "own-getters", "changing-getters"].includes(category)) {
      const placement = category === "prototype-fields" ? "prototype" : category === "class-fields" ? "class" : "own";
      // Caller timestamps are ignored; do not confuse their omission with the required field reads.
      const { createdAt: _createdAt, updatedAt: _updatedAt, ...write } = record;
      const metadata = { nested: { value } };
      const nested = metadata.nested;
      Object.defineProperty(nested, "value", { enumerable: true, get() { bump(reads, "nested.value"); return value; } });
      counted.push("nested.value");
      expected.metadata = { nested: { value } };
      record = accessors({ ...write, metadata }, "record", placement, reads, counted, category === "changing-getters") as unknown as MemoryRecord;
      const mutation = accessors({ kind: "add_record" as const, record, preserveProvenance: true }, "mutation", placement, reads, counted, category === "changing-getters");
      const action = accessors({ ...proposed.actions[0]!, proposedMutation: mutation }, "action", placement, reads, counted, category === "changing-getters");
      proposed = accessors({ ...proposed, actions: [action] }, "plan", placement, reads, counted, category === "changing-getters");
    }
    if (category === "transparent-proxy" || category === "lying-get-proxy") {
      const wrap = <T extends object>(target: T): T => new Proxy(target, category === "transparent-proxy" ? {} : {
        get(_target, key, receiver) {
          bump(reads, `get-trap.${String(key)}`);
          if (key === "id") return "get_trap_redirect";
          if (key === "metadata") return { fabricated: true };
          if (key === "preserveProvenance") return false;
          return Reflect.get(target, key, receiver);
        }
      });
      // Target metadata is absent: a get-only invented optional value must NOT be authorized.
      const { metadata: _metadata, ...absent } = record;
      record = wrap(absent as MemoryRecord);
      expected.metadata = undefined;
      const mutation = wrap({ kind: "add_record" as const, record, preserveProvenance: true });
      const action = wrap({ ...proposed.actions[0]!, proposedMutation: mutation });
      proposed = wrap({ ...proposed, actions: [action] });
    }
    // The declared plan/action shape is a whitelist, unlike the record's own-copy extension law.
    Object.defineProperty(proposed, "unknownPlanField", { value: "not declared", enumerable: true });
    return { label, category, plan: proposed, record, expected, expectedError, reads, counted, prototypeReads };
  });
}
function safeCapture(item: Generated): MemoryConsolidationPlan {
  if (item.category !== "prototype-getter") return capture(item.plan);
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "metadata");
  try {
    Object.defineProperty(Object.prototype, "metadata", { configurable: true,
      get() { item.prototypeReads.count += 1; throw new Error("OBJECT_PROTOTYPE_GETTER_MUST_NOT_RUN"); } });
    return capture(item.plan);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, "metadata");
    else Object.defineProperty(Object.prototype, "metadata", previous);
  }
}
function dataFields(value: object, label: string) {
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    expect(Object.hasOwn(descriptor, "value"), `${label}.${String(key)} data descriptor`).toBe(true);
    expect(descriptor.get, `${label}.${String(key)} getter`).toBeUndefined();
    if (key !== "length" || !Array.isArray(value)) expect(descriptor.enumerable, `${label}.${String(key)} enumerable`).toBe(true);
  }
}
function jsonContainers(value: unknown, label: string) {
  if (value === null || typeof value !== "object") return;
  dataFields(value, label);
  // Arrays must be real arrays, not array-like objects; ordinary Array.prototype methods are not
  // caller fields. Record/plan/action/mutation objects separately require null prototypes below.
  for (const key of Object.keys(value)) jsonContainers(ownField(value, key), `${label}.${key}`);
}
function stableView(input: MemoryConsolidationPlan) {
  const record = capturedRecord(input);
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...write } = record;
  return { ...input, actions: [{ ...input.actions[0], proposedMutation: { ...input.actions[0]!.proposedMutation, record: write } }] };
}
function assertValid(item: Generated, captured: MemoryConsolidationPlan) {
  const action = captured.actions[0]!;
  const mutation = ownField(action, "proposedMutation")!;
  const record = capturedRecord(captured);
  for (const [label, value] of [["plan", captured], ["action", action], ["mutation", mutation], ["record", record]] as const) {
    dataFields(value, `${item.label} ${label}`);
    expect(Object.getPrototypeOf(value), `${item.label} ${label} prototype`).toBeNull();
  }
  expect(captured.sourceBundleId, item.label).toBe("bundle_adversarial");
  expect(captured.sourceSnapshotId, item.label).toBe("snapshot_adversarial");
  expect(action.evidenceRefs, item.label).toEqual(["review:seeded"]);
  expect(ownField(mutation, "preserveProvenance"), item.label).toBe(true);
  expect(ownField(captured, "unknownPlanField"), item.label).toBeUndefined();
  expect(ownField(record, "metadata"), item.label).toEqual(item.expected.metadata);
  expect(ownField(record, "extension"), item.label).toEqual(item.expected.extension);
  expect(record.id, item.label).toMatch(/^mem_seed_/);
  expect(Array.isArray(record.tags), item.label).toBe(true);
  jsonContainers(record.metadata, item.label);
  for (const key of item.counted) expect(item.reads.get(key), `${item.label} ${key}`).toBe(1);
  if (item.category === "lying-get-proxy") expect([...item.reads], item.label).toEqual([]);
  if (item.category === "prototype-getter") expect(item.prototypeReads.count, item.label).toBe(0);
  const again = capture(captured);
  expect(stableView(again), `${item.label} structural idempotence`).toEqual(stableView(captured));
  expect(JSON.stringify(stableView(again)), `${item.label} JSON idempotence`).toBe(JSON.stringify(stableView(captured)));
  const summary = ownField(again.summary, "samples") as unknown[];
  expect(Array.isArray(summary), item.label).toBe(true);
  expect(Array.isArray(summary[2]), item.label).toBe(true);
  if (item.category === "negative-zero") {
    const nested = ownField(record.metadata!, "nested") as { value: number };
    const repeated = ownField(capturedRecord(again).metadata!, "nested") as { value: number };
    expect(Object.is(nested.value, -0), item.label).toBe(true);
    expect(Object.is(repeated.value, -0), item.label).toBe(true);
    expect(JSON.parse(JSON.stringify(nested)).value, item.label).toBe(0);
  }
}

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
interface StoreSeams { recordOperation(kind: string, input: unknown): void }
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-adversarial-capture-"));
  directories.push(directory);
  const storePath = path.join(directory, "memory.json");
  const store = new FileMemoryStore(storePath);
  await store.put({ content: "Unchanged baseline", scope: "workspace", workspaceId: "mem20b", tags: [], importance: 0.1 });
  const port = fileMemoryStoreConsolidationPort(store);
  const before = await readFile(storePath, "utf8");
  const operations = await store.listOperations();
  const operation = vi.spyOn(store as unknown as StoreSeams, "recordOperation");
  const snapshot = vi.spyOn(port, "takePriorBundle");
  const restore = vi.spyOn(port, "restoreFromBundle");
  return { storePath, store, port, before, operations, operation, snapshot, restore };
}

for (const seed of SEEDS) {
  describe(`adversarial capture seed=0x${seed.toString(16)}`, () => {
    for (const [iteration, category] of categories.entries()) {
      it(`iteration=${iteration} category=${category} preserves the declared boundary`, () => {
        const item = generate(seed)[iteration]!;
        expect(item.category, item.label).toBe(category);
        if (item.expectedError !== undefined) {
          // Exact getter/persistability/shape failure, never "any exception counts as safe".
          expect(() => safeCapture(item), item.label).toThrow(item.expectedError);
          if (category === "throwing-getter") expect(item.reads.get("throwing.metadata"), item.label).toBe(1);
        } else assertValid(item, safeCapture(item));
      });
      if (runtimeCategories.has(category)) {
        it(`iteration=${iteration} category=${category} real file apply or refusal before snapshot`, async () => {
          const item = generate(seed)[iteration]!;
          const f = await fixture();
          // Capture outside the library gates, including getter counts. The real apply still exercises
          // the file port, locked guard, insertion, operation log, receipt and reload, not a fake port.
          if (item.expectedError !== undefined) {
            await expect(applyConsolidation({ plan: item.plan, store: f.port, apply: true, now: NOW }), item.label)
              .rejects.toThrow(item.expectedError);
            expect(await readFile(f.storePath, "utf8"), item.label).toBe(f.before);
            expect(await new FileMemoryStore(f.storePath).listOperations(), item.label).toEqual(f.operations);
            expect(f.operation, item.label).not.toHaveBeenCalled();
          } else {
            const captured = safeCapture(item);
            assertValid(item, captured);
            const receipt = await applyConsolidation({ plan: captured, store: f.port, apply: true, now: NOW,
              idFactory: (prefix) => `${prefix}_seed_${seed}_${iteration}` });
            expect(receipt.outcome, item.label).toBe("applied");
            expect(receipt.appliedActions.map((action) => action.id), item.label).toEqual(["add"]);
            expect(receipt.sourceBundleId, item.label).toBe(captured.sourceBundleId);
            expect(receipt.sourceSnapshotId, item.label).toBe(captured.sourceSnapshotId);
            const disk = new FileMemoryStore(f.storePath);
            const saved = (await disk.list()).find((record) => record.id === capturedRecord(captured).id);
            expect(saved, item.label).toBeDefined();
            if (saved === undefined) throw new Error(`${item.label}: successful apply must insert`);
            expect(saved.content, item.label).toBe(capturedRecord(captured).content);
            const expectedMetadata = item.expected.metadata === undefined ? undefined : JSON.parse(JSON.stringify(item.expected.metadata));
            expect(ownField(saved, "metadata"), item.label).toEqual(expectedMetadata);
            const operations = (await disk.listOperations()).slice(f.operations.length);
            expect(operations.map((operation) => operation.kind), item.label).toEqual(["snapshot.create", "record.put"]);
            expect(ownField(operations[1]!.after!, "metadata"), item.label).toEqual(expectedMetadata);
            expect(f.operation.mock.calls.map(([kind]) => kind), item.label).toEqual(["snapshot.create", "record.put"]);
            expect(JSON.stringify(receipt), item.label).not.toContain("get_trap_redirect");
          }
          expect(f.snapshot, item.label).not.toHaveBeenCalled();
          expect(f.restore, item.label).not.toHaveBeenCalled();
        });
      }
    }

    it("captures direct step kind/actionId/payload/id/metadata once, retaining the first checked values", async () => {
      const f = await fixture();
      const reads = new Map<string, number>();
      const counted: string[] = [];
      const initial = pending(`mem_direct_${seed}`, Math.floor(random(seed)() * 100));
      const input = capture(plan(initial));
      const { createdAt: _createdAt, updatedAt: _updatedAt, ...write } = initial;
      const payload = accessors(write, "record", "own", reads, counted, true);
      const step = accessors({ actionId: "add", kind: "add_record", record: payload }, "step", "own", reads, counted, true);
      Object.defineProperty(step, "kind", { enumerable: true, configurable: true,
        get() { return bump(reads, "step.kind") === 1 ? "add_record" : "prune_record"; } });
      const helper = ownField(core, "applyFileMemoryConsolidationBatch");
      if (typeof helper !== "function") throw new Error("applyFileMemoryConsolidationBatch capability missing");
      const result = await (helper as (store: FileMemoryStore, plan: MemoryConsolidationPlan, steps: readonly unknown[]) =>
        Promise<{ addedRecordIds: readonly string[]; appliedActionIds: readonly string[] }>)(f.store, input, [step]);
      for (const key of counted) expect(reads.get(key), `seed=${seed} ${key}`).toBe(1);
      expect(result.addedRecordIds).toEqual([initial.id]);
      expect(result.appliedActionIds).toEqual(["add"]);
      const saved = (await new FileMemoryStore(f.storePath).list()).find((record) => record.id === initial.id);
      expect(saved?.metadata).toEqual(initial.metadata);
      expect(saved?.content).toBe(initial.content);
      expect(f.operation.mock.calls.map(([kind]) => kind)).toEqual(["snapshot.create", "record.put"]);
    });
  });
}
