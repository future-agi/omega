import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as core from "@omega/core";
import {
  FileMemoryStore, applyConsolidation, type MemoryConsolidationAction,
  type MemoryConsolidationPlan, type MemoryRecord
} from "@omega/core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { fileMemoryStoreConsolidationPort } from "./memory-rest-cycle-apply.js";
import { ownField } from "./own-fields.js";

// Source expectations, NOT execution evidence: 2 seeds x 11 branches x 9 capture shapes = 198;
// 2 seeds x 11 branches x (one real apply/skip + one real refusal) = 44;
// 7 skipped-array fields x 2 placements x 2 routes = 28; 2 prototype-pollution controls = 2.
// Total 272. Every branch/shape is enumerated per seed; PRNG changes finite leaves, order, and
// the real-store shape selection only. VM reporter names carry all four census dimensions.
const SEEDS = [0x20b1711, 0x5eed0011] as const;
const NOW = "2000-01-01T00:00:00.000Z";
const SHAPES = ["own-data", "prototype-changing", "own-changing", "null-prototype-lists",
  "transparent-proxy", "lying-get-proxy", "frozen", "sealed", "throwing-getter"] as const;
type Shape = typeof SHAPES[number];
type Fields = Record<PropertyKey, unknown>;
type Row = {
  action: string; descriptor: string; branch: string; disposition: "applied" | "skipped";
};
const ROWS = [
  { action: "write_memory_record", descriptor: "add_record", branch: "declared-write", disposition: "applied" },
  { action: "archive_working_memory", descriptor: "archive_record", branch: "declared-write", disposition: "applied" },
  { action: "replay_episode", descriptor: "replay_record", branch: "declared-write", disposition: "applied" },
  { action: "promote_semantic_memory", descriptor: "promote_record_kind", branch: "declared-write", disposition: "applied" },
  { action: "promote_procedural_memory", descriptor: "promote_record_kind", branch: "declared-write", disposition: "applied" },
  { action: "prune_memory", descriptor: "prune_record", branch: "declared-write", disposition: "applied" },
  { action: "review_conflict", descriptor: "review_conflict_links", branch: "declared-skip", disposition: "skipped" },
  { action: "refresh_retrieval_index", descriptor: "refresh_retrieval_index", branch: "declared-skip", disposition: "skipped" },
  { action: "write_memory_record", descriptor: "absent", branch: "absent-descriptor", disposition: "skipped" },
  { action: "runtime_unknown_action", descriptor: "prune_record", branch: "unknown-action", disposition: "skipped" },
  { action: "write_memory_record", descriptor: "runtime_unknown_descriptor", branch: "unknown-descriptor", disposition: "skipped" }
] as const satisfies readonly Row[];
const SKIPPED = ROWS.filter((row) => row.branch === "declared-skip");
const SYMBOL_EXTENSION = Symbol("unknown-own-enumerable");
const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
function random(seed: number) {
  let state = seed >>> 0;
  return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 0x100000000; };
}
function shapesFor(seed: number, index: number): Shape[] {
  const next = random(seed ^ (index + 1));
  const shapes: Shape[] = [...SHAPES];
  for (let n = shapes.length - 1; n > 0; n -= 1) {
    const other = Math.floor(next() * (n + 1));
    [shapes[n], shapes[other]] = [shapes[other]!, shapes[n]!];
  }
  return shapes;
}
function json<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function capture(plan: MemoryConsolidationPlan): MemoryConsolidationPlan {
  // Namespace access avoids a named-import failure on a tests-only RED base.
  const helper = ownField(core, "captureConsolidationBatchPlan");
  if (typeof helper !== "function") throw new Error("captureConsolidationBatchPlan capability missing");
  return (helper as (plan: MemoryConsolidationPlan) => MemoryConsolidationPlan)(plan);
}
function arrayKeys(descriptor: string): readonly string[] {
  switch (descriptor) {
    case "review_conflict_links": return ["linkIds", "recordIds", "blockIds", "missingEndpointIds"];
    case "refresh_retrieval_index": return ["sourceActionIds", "recordIds", "blockIds"];
    case "replay_record": return ["outputArtifactKinds"];
    default: return [];
  }
}
function record(id: string, kind: NonNullable<MemoryRecord["kind"]> = "working"): MemoryRecord {
  return { id, kind, scope: "workspace", workspaceId: "mem20b", content: `Record ${id}`,
    importance: 0.3, tags: ["original"], createdAt: NOW, updatedAt: NOW };
}
interface Context {
  anchor: MemoryRecord; subject: MemoryRecord; sourceBundleId: string; sourceSnapshotId: string;
}
function pureContext(row: Row): Context {
  return { anchor: record("mem_anchor"), subject: record("mem_subject", row.descriptor === "replay_record" ? "episodic" : "working"),
    sourceBundleId: "bundle_skipped", sourceSnapshotId: "snapshot_skipped" };
}
function mutationFor(row: Row, context: Context, value: number): Fields | undefined {
  const recordId = context.subject.id;
  switch (row.descriptor) {
    case "add_record": return { kind: "add_record", record: { ...record(`mem_insert_${Math.round(value * 8)}`),
      content: `Seeded insert ${value}`, metadata: { finite: value, samples: [null, value] } }, preserveProvenance: true };
    case "archive_record": return { kind: "archive_record", recordId, fromKind: "working", targetKind: "episodic", preserveProvenance: true };
    case "replay_record": return { kind: "replay_record", recordId, outputArtifactKinds: [`artifact_${value}`, "replay_receipt"] };
    case "promote_record_kind": return { kind: "promote_record_kind", recordId, fromKind: "working",
      toKind: row.action === "promote_semantic_memory" ? "semantic" : "procedural", preserveProvenance: true };
    case "prune_record": return { kind: "prune_record", recordId, reason: "expired", preserveTombstone: true };
    case "review_conflict_links": return { kind: "review_conflict_links", linkIds: [`link_${value}`], recordIds: [recordId],
      blockIds: [`block_${value}`], missingEndpointIds: [`missing_${value}`] };
    case "refresh_retrieval_index": return { kind: "refresh_retrieval_index", sourceActionIds: ["anchor"],
      recordIds: [recordId], blockIds: [`block_${value}`] };
    case "absent": return undefined;
    default: return { kind: "runtime_unknown_descriptor", extension: { finite: value }, [SYMBOL_EXTENSION]: `symbol_${value}` };
  }
}
function actionFor(row: Row, mutation: Fields | undefined, context: Context): MemoryConsolidationAction {
  return { id: "subject", kind: row.action as MemoryConsolidationAction["kind"],
    phase: row.action === "review_conflict" ? "review" : row.action === "refresh_retrieval_index" ? "index"
      : row.action === "replay_episode" ? "replay" : "mutate", priority: "high", label: `Exercise ${row.action}`,
    detail: `Branch ${row.branch}`, dependsOnActionIds: ["anchor"], recordIds: [context.subject.id], blockIds: [],
    linkIds: [], evidenceRefs: ["review:skipped-provenance"], suggestedArtifactKinds: [],
    ...(mutation === undefined ? {} : { proposedMutation: mutation as unknown as NonNullable<MemoryConsolidationAction["proposedMutation"]> }) };
}
function planFor(subject: MemoryConsolidationAction, context: Context): MemoryConsolidationPlan {
  const anchor: MemoryConsolidationAction = { id: "anchor", kind: "archive_working_memory", phase: "mutate", priority: "high",
    label: "Ordinary archive positive control", detail: "Must really commit even when the subject is skipped",
    dependsOnActionIds: [], recordIds: [context.anchor.id], blockIds: [], linkIds: [], evidenceRefs: [], suggestedArtifactKinds: [],
    proposedMutation: { kind: "archive_record", recordId: context.anchor.id, fromKind: "working", targetKind: "episodic", preserveProvenance: true } };
  return { id: "plan_skipped_provenance", fingerprint: "fp_skipped_provenance", generatedAt: NOW,
    sourceBundleId: context.sourceBundleId, sourceSnapshotId: context.sourceSnapshotId, status: "ready",
    summary: { description: "All-kind capture with a real archive anchor" }, actions: [anchor, subject], gates: [],
    rollback: { bundleId: context.sourceBundleId, snapshotId: context.sourceSnapshotId } };
}
// Only insertion timestamps are regenerated by the established insert boundary. No other field is
// normalized away. In particular, descriptor arrays and skipped/default branch identities remain.
function actionView(action: MemoryConsolidationAction) {
  const mutation = ownField(action, "proposedMutation");
  if (mutation?.kind !== "add_record") return json(action);
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...write } = mutation.record;
  return json({ ...action, proposedMutation: { ...mutation, record: write } });
}
function changed(value: unknown): unknown {
  if (Array.isArray(value)) return ["changed-getter-value"];
  if (typeof value === "boolean") return !value;
  if (typeof value === "object" && value !== null) return { changed: true };
  return "changed-getter-value";
}
interface Tracker { reads: Map<string, number>; counted: string[]; traps: number; thrownKey?: string }
function bump(tracker: Tracker, key: string) {
  const count = (tracker.reads.get(key) ?? 0) + 1;
  tracker.reads.set(key, count);
  return count;
}
function decorate<T extends object>(values: T, shape: Shape, prefix: string, tracker: Tracker,
  options: { unknownDescriptor?: boolean; throwKey?: string; throwOnPrototype?: boolean; error: string }): T {
  const prototype = Object.create(Object.prototype) as Fields;
  const inheritedShape = shape === "prototype-changing" || (shape === "throwing-getter" && options.throwOnPrototype)
    || options.unknownDescriptor;
  const target = Object.create(shape === "null-prototype-lists" ? null : inheritedShape ? prototype : Object.prototype) as Fields;
  if (options.unknownDescriptor) {
    // Unknown runtime variants keep the existing OWN-enumerable copy law, not the declared-field
    // promotion rule. Their kind may be inherited, but extension fields must remain own to count.
    Object.defineProperty(prototype, "inheritedExtension", { value: "not-owned", enumerable: true });
    Object.defineProperty(target, "hiddenExtension", { value: "not-enumerable", enumerable: false });
  }
  for (const key of Reflect.ownKeys(values)) {
    const value = ownField(values, key);
    const label = `${prefix}.${String(key)}`;
    const throws = shape === "throwing-getter" && key === options.throwKey;
    const getter = shape === "prototype-changing" || shape === "own-changing" || throws;
    const inherited = (shape === "prototype-changing" || (throws && options.throwOnPrototype))
      && (!options.unknownDescriptor || key === "kind");
    const holder = inherited ? prototype : target;
    if (getter) {
      tracker.counted.push(label);
      Object.defineProperty(holder, key, { enumerable: !inherited, configurable: true,
        get() {
          const count = bump(tracker, label);
          if (throws) { tracker.thrownKey = label; throw new Error(options.error); }
          return count === 1 ? value : changed(value);
        } });
    } else Object.defineProperty(holder, key, { value, enumerable: true, configurable: true, writable: true });
  }
  if (shape === "frozen") Object.freeze(target);
  if (shape === "sealed") Object.seal(target);
  if (shape === "transparent-proxy") return new Proxy(target, {}) as unknown as T;
  if (shape === "lying-get-proxy") return new Proxy(target, {
    get() { tracker.traps += 1; return "fabricated-get-trap"; }
  }) as unknown as T;
  return target as unknown as T;
}
function generate(seed: number, index: number, shape: Shape, context = pureContext(ROWS[index]!), descriptorOnly = false) {
  const row = ROWS[index]!;
  const value = Math.floor(random(seed ^ (index + 17))() * 100000) / 8;
  const descriptor = mutationFor(row, context, value);
  const plainAction = actionFor(row, descriptor, context);
  const expectedActions = planFor(plainAction, context).actions.map(actionView);
  const tracker: Tracker = { reads: new Map(), counted: [], traps: 0 };
  const error = `DECLARED_CAPTURE_GETTER_seed_${seed}_branch_${row.branch}_${index}`;
  const arrays = arrayKeys(row.descriptor).map((key) => ({ key, value: descriptor![key] as string[] }));
  if (shape === "null-prototype-lists") {
    for (const array of arrays) Object.setPrototypeOf(array.value, null);
    for (const key of ["dependsOnActionIds", "recordIds", "blockIds", "linkIds", "evidenceRefs", "suggestedArtifactKinds"] as const) {
      Object.setPrototypeOf(plainAction[key], null);
    }
  }
  if (shape === "frozen" || shape === "sealed") {
    for (const array of arrays) shape === "frozen" ? Object.freeze(array.value) : Object.seal(array.value);
  }
  const mutation = descriptor === undefined ? undefined : decorate(descriptor, shape, "mutation", tracker, {
    unknownDescriptor: row.branch === "unknown-descriptor", throwKey: Object.keys(descriptor).find((key) => key !== "kind")!,
    throwOnPrototype: (seed + index) % 2 === 0, error
  });
  const actionValues = { ...plainAction, ...(mutation === undefined ? {} : { proposedMutation: mutation }) };
  // A missing descriptor has no descriptor getter to throw; a declared action label supplies the
  // corresponding capture refusal. Readiness still sees ordinary kind/rollback and a valid anchor.
  const action = decorate(actionValues, descriptorOnly || (shape === "throwing-getter" && mutation !== undefined) ? "own-data" : shape,
    "action", tracker, { throwKey: "label", throwOnPrototype: (seed + index) % 2 === 0, error });
  return { row, plan: planFor(action as MemoryConsolidationAction, context), context, expectedActions,
    descriptor, arrays, tracker, error, shape };
}
type Generated = ReturnType<typeof generate>;
function dataOnly(value: object, label: string) {
  expect(Object.getPrototypeOf(value), `${label} prototype`).toBeNull();
  expect(Object.isFrozen(value), `${label} frozen`).toBe(true);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    expect(Object.hasOwn(descriptor, "value"), `${label}.${String(key)} data`).toBe(true);
    expect(descriptor.get, `${label}.${String(key)} getter`).toBeUndefined();
  }
}
function assertCapture(item: Generated, captured: MemoryConsolidationPlan) {
  dataOnly(captured, "plan");
  dataOnly(captured.actions[1]!, "action");
  expect(captured.actions.map(actionView)).toEqual(item.expectedActions);
  const mutation = ownField(captured.actions[1]!, "proposedMutation");
  if (item.row.descriptor === "absent") expect(mutation).toBeUndefined();
  else {
    expect(mutation).toBeDefined();
    dataOnly(mutation!, "mutation");
    for (const { key, value } of item.arrays) {
      const list = ownField(mutation, key);
      expect(Array.isArray(list), key).toBe(true);
      expect(list, key).not.toBe(value);
      expect(Object.isFrozen(list), key).toBe(true);
    }
    if (item.row.branch === "unknown-descriptor") {
      expect(ownField(mutation, "extension")).toBe(item.descriptor!["extension"]); // deliberately shallow unknown law
      expect(ownField(mutation, SYMBOL_EXTENSION)).toBe(item.descriptor![SYMBOL_EXTENSION]);
      expect(ownField(mutation, "hiddenExtension")).toBeUndefined();
      expect(ownField(mutation, "inheritedExtension")).toBeUndefined();
    }
  }
  for (const key of item.tracker.counted) expect(item.tracker.reads.get(key), key).toBe(1);
  expect(item.tracker.traps).toBe(0);
}
async function fixture(row: Row) {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-skipped-provenance-"));
  directories.push(directory);
  const storePath = path.join(directory, "memory.json");
  const store = new FileMemoryStore(storePath);
  const anchor = await store.put({ content: "Fresh archive anchor", kind: "working", scope: "workspace", workspaceId: "mem20b", tags: ["anchor"], importance: 0.3 });
  const subject = await store.put({ content: "Separate subject", kind: row.descriptor === "replay_record" ? "episodic" : "working",
    scope: "workspace", workspaceId: "mem20b", tags: ["original"], importance: 0.3 });
  const source = await store.exportSnapshot({ label: "all-kind-source" });
  const context: Context = { anchor, subject, sourceBundleId: source.id, sourceSnapshotId: source.snapshot.id };
  const port = fileMemoryStoreConsolidationPort(store);
  const snapshot = vi.spyOn(port, "takePriorBundle");
  const restore = vi.spyOn(port, "restoreFromBundle");
  const put = vi.spyOn(port, "putRecord");
  const remove = vi.spyOn(port, "deleteRecord");
  const operations = await store.listOperations();
  const before = await readFile(storePath, "utf8");
  return { context, store, storePath, port, snapshot, restore, put, remove, operations, before };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Receipt = Awaited<ReturnType<typeof applyConsolidation>>;
function apply(plan: MemoryConsolidationPlan, f: Fixture) {
  return applyConsolidation({ plan, store: f.port, apply: true, now: NOW,
    idFactory: (prefix) => `${prefix}_all_kind_skipped` });
}
function assertNoLegacyCalls(f: Fixture) {
  expect(f.snapshot).not.toHaveBeenCalled();
  expect(f.restore).not.toHaveBeenCalled();
  expect(f.put).not.toHaveBeenCalled();
  expect(f.remove).not.toHaveBeenCalled();
}
async function assertCommitted(f: Fixture, row: Row, receipt: Receipt, expectedDescriptor?: Fields) {
  expect(receipt.outcome).toBe("applied");
  expect(receipt.applied).toBe(true);
  expect(receipt.checks.map((check) => [check.name, check.status])).toEqual([
    ["plan_status_ready", "passed"], ["rollback_ref_present", "passed"],
    ["store_injected", "passed"], ["mutable_actions_present", "passed"]
  ]);
  const appliedSubject = row.disposition === "applied";
  expect(receipt.appliedActions.map((action) => action.id)).toEqual(appliedSubject ? ["anchor", "subject"] : ["anchor"]);
  expect(receipt.skippedActionIds).toEqual(appliedSubject ? [] : ["subject"]);
  expect(receipt.plannedActions.map((action) => action.id)).toEqual(["anchor", "subject"]);
  const disk = new FileMemoryStore(f.storePath);
  const records = await disk.list();
  const anchor = records.find((entry) => entry.id === f.context.anchor.id);
  expect(anchor?.kind).toBe("episodic");
  expect(anchor?.content).toBe(f.context.anchor.content);
  expect(anchor?.createdAt).toBe(f.context.anchor.createdAt);
  expect(ownField(anchor, "metadata")).toEqual({ _provenance: { fromKind: "working", archivedAt: expect.any(String) } });
  const subject = records.find((entry) => entry.id === f.context.subject.id);
  let subjectOperation: string | undefined;
  let writtenId = f.context.subject.id;
  if (!appliedSubject) expect(subject).toEqual(f.context.subject);
  else switch (row.descriptor) {
    case "add_record": {
      const proposed = expectedDescriptor!["record"] as MemoryRecord;
      const saved = records.find((entry) => entry.id === proposed.id);
      expect(saved).toBeDefined();
      expect(saved?.content).toBe(proposed.content);
      expect(saved?.tags).toEqual(proposed.tags);
      expect(saved?.metadata).toEqual(proposed.metadata);
      expect(subject).toEqual(f.context.subject);
      writtenId = proposed.id;
      subjectOperation = "record.put";
      break;
    }
    case "archive_record": case "promote_record_kind":
      expect(subject?.kind).toBe(row.descriptor === "archive_record" ? "episodic"
        : row.action === "promote_semantic_memory" ? "semantic" : "procedural");
      expect(subject?.content).toBe(f.context.subject.content);
      expect(subject?.createdAt).toBe(f.context.subject.createdAt);
      expect(subject?.metadata).toEqual({ _provenance: { fromKind: "working",
        [row.descriptor === "archive_record" ? "archivedAt" : "promotedAt"]: expect.any(String) } });
      subjectOperation = "record.consolidate";
      break;
    case "replay_record":
      expect(subject?.kind).toBe("episodic");
      expect(subject?.content).toBe(f.context.subject.content);
      expect(subject?.tags).toEqual(["original", "replayed"]);
      expect(subject?.metadata).toEqual({ _replay: { requestedAt: expect.any(String),
        outputArtifactKinds: expectedDescriptor!["outputArtifactKinds"] } });
      subjectOperation = "record.consolidate";
      break;
    case "prune_record":
      expect(subject).toBeUndefined();
      subjectOperation = "record.delete";
      break;
    default: throw new Error(`Unaccounted intended apply ${row.action}/${row.descriptor}`);
  }
  expect(records).toHaveLength(appliedSubject && row.descriptor === "add_record" ? 3
    : appliedSubject && row.descriptor === "prune_record" ? 1 : 2);
  expect(receipt.archivedRecordIds).toEqual(appliedSubject && row.descriptor === "archive_record"
    ? [f.context.anchor.id, f.context.subject.id] : [f.context.anchor.id]);
  expect(receipt.promotedRecordIds).toEqual(appliedSubject && row.descriptor === "promote_record_kind" ? [f.context.subject.id] : []);
  expect(receipt.prunedRecordIds).toEqual(appliedSubject && row.descriptor === "prune_record" ? [f.context.subject.id] : []);
  const operations = (await disk.listOperations()).slice(f.operations.length);
  expect(operations.map((operation) => operation.kind)).toEqual(["snapshot.create", "record.consolidate",
    ...(subjectOperation === undefined ? [] : [subjectOperation])]);
  expect(operations[1]?.memoryId).toBe(f.context.anchor.id);
  expect(ownField(operations[1]?.after, "kind")).toBe("episodic");
  if (subjectOperation !== undefined) {
    expect(operations[2]?.memoryId).toBe(writtenId);
    if (subjectOperation === "record.delete") expect(ownField(operations[2]?.before, "id")).toBe(writtenId);
    else expect(ownField(operations[2]?.after, "id")).toBe(writtenId);
  }
  const prior = ownField(receipt, "rollbackBundle")?.priorBundle.records;
  expect(prior).toHaveLength(2);
  expect(prior?.find((entry) => entry.id === f.context.anchor.id)).toEqual(f.context.anchor);
  expect(prior?.find((entry) => entry.id === f.context.subject.id)).toEqual(f.context.subject);
  assertNoLegacyCalls(f);
}
function assertReceipt(receipt: Receipt, expectedActions: unknown, context: Context) {
  for (const view of [receipt, json(receipt)]) {
    expect(view.sourceBundleId).toBe(context.sourceBundleId);
    expect(view.sourceSnapshotId).toBe(context.sourceSnapshotId);
    expect(view.plannedActions.map(actionView)).toEqual(expectedActions);
    for (const action of view.appliedActions) {
      expect(actionView(action)).toEqual(view.plannedActions.map(actionView).find((candidate) => candidate.id === action.id));
    }
  }
}

// This is a whole-file coverage contract: filtered, skipped, or .only subsets intentionally fail.
// The frozen oracle is independent of ROWS/SEEDS/SHAPES, arrayKeys, and test registration.
// Completion means all original body assertions passed; aggregate PASS must also cover cleanup.
type CoverageDisposition = "captureOnly" | "captureRefused" | "realApplied" | "realSkipped" | "realRefused";
type CoverageCounts = readonly [number, number, number, number, number, number, number, number];
type ExpectedCoverageRow = readonly [action: string, descriptor: string, branch: string,
  intended: Row["disposition"], realShapes: readonly [Shape, Shape], counts: CoverageCounts, arrays: readonly string[]];
const COVERAGE_COLUMNS = ["completedCases", "realFileCases", "captureOnly", "captureRefused",
  "realApplied", "realSkipped", "realRefused", "anchorCommits"] as const;
const COVERAGE_KEY_COLUMNS = ["seed", "action", "descriptor", "branch", "disposition", "shape",
  "route", "placement", "array", "control"] as const;
const COVERAGE_SEEDS = [0x20b1711, 0x5eed0011] as const;
const COVERAGE_SHAPES: readonly Shape[] = ["own-data", "prototype-changing", "own-changing", "null-prototype-lists",
  "transparent-proxy", "lying-get-proxy", "frozen", "sealed", "throwing-getter"];
// Counts are the frozen source census, not a denominator inferred from successful completions.
// realShapes pins the existing generator's first non-throwing shape for each seed without rerunning it.
const EXPECTED_COVERAGE: readonly ExpectedCoverageRow[] = [
  ["write_memory_record", "add_record", "declared-write", "applied", ["lying-get-proxy", "lying-get-proxy"],
    [22, 4, 16, 2, 2, 0, 2, 2], []],
  ["archive_working_memory", "archive_record", "declared-write", "applied", ["frozen", "sealed"],
    [22, 4, 16, 2, 2, 0, 2, 2], []],
  ["replay_episode", "replay_record", "declared-write", "applied", ["null-prototype-lists", "sealed"],
    [22, 4, 16, 2, 2, 0, 2, 2], []],
  ["promote_semantic_memory", "promote_record_kind", "declared-write", "applied", ["null-prototype-lists", "sealed"],
    [22, 4, 16, 2, 2, 0, 2, 2], []],
  ["promote_procedural_memory", "promote_record_kind", "declared-write", "applied", ["lying-get-proxy", "sealed"],
    [22, 4, 16, 2, 2, 0, 2, 2], []],
  ["prune_memory", "prune_record", "declared-write", "applied", ["sealed", "transparent-proxy"],
    [22, 4, 16, 2, 2, 0, 2, 2], []],
  ["review_conflict", "review_conflict_links", "declared-skip", "skipped", ["sealed", "frozen"],
    [39, 21, 16, 2, 0, 19, 2, 19], ["linkIds", "recordIds", "blockIds", "missingEndpointIds"]],
  ["refresh_retrieval_index", "refresh_retrieval_index", "declared-skip", "skipped", ["sealed", "sealed"],
    [35, 17, 16, 2, 0, 15, 2, 15], ["sourceActionIds", "recordIds", "blockIds"]],
  ["write_memory_record", "absent", "absent-descriptor", "skipped", ["sealed", "own-changing"],
    [22, 4, 16, 2, 0, 2, 2, 2], []],
  ["runtime_unknown_action", "prune_record", "unknown-action", "skipped", ["sealed", "sealed"],
    [22, 4, 16, 2, 0, 2, 2, 2], []],
  ["write_memory_record", "runtime_unknown_descriptor", "unknown-descriptor", "skipped", ["own-changing", "own-changing"],
    [22, 4, 16, 2, 0, 2, 2, 2], []]
];
function coverageKey(seed: number, row: Row, shape: Shape, disposition: CoverageDisposition, route: string,
  placement = "matrix", array = "none", control = "none") {
  return [`0x${seed.toString(16)}`, row.action, row.descriptor, row.branch, disposition,
    shape, route, placement, array, control] as const;
}
function emptyCoverageTally() {
  return { total: Array<number>(8).fill(0),
    byBranch: Object.create(null) as Record<string, number[]>,
    byActionKind: Object.create(null) as Record<string, number[]>,
    byDescriptorKind: Object.create(null) as Record<string, number[]> };
}
function addCoverageCounts(tally: ReturnType<typeof emptyCoverageTally>, row: Row, counts: CoverageCounts) {
  const targets = [tally.total,
    tally.byBranch[JSON.stringify([row.action, row.descriptor, row.branch])] ??= Array<number>(8).fill(0),
    tally.byActionKind[row.action] ??= Array<number>(8).fill(0),
    tally.byDescriptorKind[row.descriptor] ??= Array<number>(8).fill(0)];
  for (const target of targets) for (let index = 0; index < 8; index += 1) target[index] = target[index]! + counts[index]!;
}
const completedCoverage: ReturnType<typeof coverageKey>[] = [];
const completedTally = emptyCoverageTally();
function recordCompletion(...args: Parameters<typeof coverageKey>) {
  completedCoverage.push(coverageKey(...args));
  const disposition = args[3];
  const applied = disposition === "realApplied";
  const skipped = disposition === "realSkipped";
  const refused = disposition === "realRefused";
  // Subject skips are successful executions, not Vitest skips. The anchor is a separate commit.
  addCoverageCounts(completedTally, args[1], [1, Number(applied || skipped || refused),
    Number(disposition === "captureOnly"), Number(disposition === "captureRefused"),
    Number(applied), Number(skipped), Number(refused), Number(applied || skipped)]);
}
afterAll(() => {
  const expectedKeys: string[] = [];
  const expectedTally = emptyCoverageTally();
  const requireCompletion = (...args: Parameters<typeof coverageKey>) => { expectedKeys.push(JSON.stringify(coverageKey(...args))); };
  for (const [action, descriptor, branch, intended, realShapes, counts, arrays] of EXPECTED_COVERAGE) {
    const row: Row = { action, descriptor, branch, disposition: intended };
    addCoverageCounts(expectedTally, row, counts);
    for (const [index, seed] of COVERAGE_SEEDS.entries()) {
      for (const shape of COVERAGE_SHAPES) requireCompletion(seed, row, shape,
        shape === "throwing-getter" ? "captureRefused" : "captureOnly", shape === "throwing-getter" ? "capture" : "capture-capture");
      requireCompletion(seed, row, realShapes[index]!, intended === "applied" ? "realApplied" : "realSkipped", "capture-capture-apply");
      requireCompletion(seed, row, "throwing-getter", "realRefused", "raw-apply", "matrix", "none", "capture-before-observer");
    }
    for (const array of arrays) for (const placement of ["own-data", "prototype-changing"] as const) {
      for (const route of ["raw-apply", "capture-capture-apply"]) {
        requireCompletion(COVERAGE_SEEDS[0], row, placement, "realSkipped", route, placement, array, "array-mutation");
      }
    }
    if (arrays.length > 0) requireCompletion(COVERAGE_SEEDS[1], row, "own-data", "realSkipped", "capture-capture-apply",
      "prototype-only-optional", "none", "prototype-only-optional");
  }
  const completedKeys = completedCoverage.map((key) => JSON.stringify(key));
  expect(expectedKeys).toHaveLength(272);
  expect(new Set(expectedKeys).size, "frozen oracle keys must be unique").toBe(272);
  expect(new Set(completedKeys).size, "duplicate successful completion keys").toBe(completedKeys.length);
  expect(completedKeys.slice().sort(), "missing or unexpected successful completion keys").toEqual(expectedKeys.sort());
  expect(completedTally.total).toEqual([272, 74, 176, 22, 12, 40, 22, 52]);
  expect(completedTally.total[2]! + completedTally.total[3]!, "pure capture completions").toBe(198);
  expect(completedTally).toEqual(expectedTally);
  const line = JSON.stringify({ schema: "mem20b.executed-coverage.v1", countColumns: COVERAGE_COLUMNS,
    ...completedTally, dimensions: Object.fromEntries(COVERAGE_KEY_COLUMNS.map((column, index) =>
      [column, [...new Set(completedCoverage.map((key) => key[index]!))].sort()])) });
  expect(line.length, "bounded synthetic coverage JSON").toBeLessThanOrEqual(16384);
  console.info(line);
});

for (const seed of SEEDS) {
  for (const [index, row] of ROWS.entries()) {
    const identity = `seed=0x${seed.toString(16)} action=${row.action} descriptor=${row.descriptor} branch=${row.branch}`;
    const shapes = shapesFor(seed, index);
    describe(identity, () => {
      for (const shape of shapes) {
        it(`shape=${shape} disposition=${shape === "throwing-getter" ? "capture-refused" : "captured"} intended=${row.disposition}`, () => {
          const item = generate(seed, index, shape);
          if (shape === "throwing-getter") {
            expect(() => capture(item.plan)).toThrow(item.error);
            expect(item.tracker.thrownKey).toBeDefined();
            expect(item.tracker.reads.get(item.tracker.thrownKey!)).toBe(1);
            recordCompletion(seed, row, shape, "captureRefused", "capture");
            return;
          }
          const first = capture(item.plan);
          assertCapture(item, first);
          const second = capture(first);
          assertCapture(item, second); // Original changing getters cannot be consulted again.
          expect(second.actions.map(actionView)).toEqual(first.actions.map(actionView));
          expect(JSON.stringify(second.actions.map(actionView))).toBe(JSON.stringify(first.actions.map(actionView)));
          // Frozen/sealed callers remain untouched. Unknown extension objects intentionally retain
          // shallow identity; no new generic clone or policy for unknown runtime payloads is claimed.
          if (shape !== "frozen" && shape !== "sealed") {
            for (const array of item.arrays) Array.prototype.push.call(array.value, "after-pure-capture");
            assertCapture(item, first);
            assertCapture(item, second);
          }
          recordCompletion(seed, row, shape, "captureOnly", "capture-capture");
        });
      }
      const realShape = shapes.find((shape) => shape !== "throwing-getter")!;
      it(`shape=${realShape} disposition=${row.disposition} venue=real-file route=capture-capture-apply`, async () => {
        const f = await fixture(row);
        const item = generate(seed, index, realShape, f.context);
        const first = capture(item.plan);
        const second = capture(first);
        const receipt = await apply(second, f);
        await assertCommitted(f, row, receipt, item.descriptor);
        assertCapture(item, first);
        assertCapture(item, second);
        assertReceipt(receipt, item.expectedActions, f.context);
        recordCompletion(seed, row, realShape, row.disposition === "applied" ? "realApplied" : "realSkipped", "capture-capture-apply");
      });
      it("shape=throwing-getter disposition=refused venue=real-file branch-boundary=capture-before-observer", async () => {
        const f = await fixture(row);
        const item = generate(seed, index, "throwing-getter", f.context);
        const observer = vi.spyOn(f.port, "listRecords");
        await expect(apply(item.plan, f)).rejects.toThrow(item.error);
        expect(item.tracker.thrownKey).toBeDefined();
        expect(item.tracker.reads.get(item.tracker.thrownKey!)).toBe(1);
        expect(observer).not.toHaveBeenCalled();
        expect(await readFile(f.storePath, "utf8")).toBe(f.before);
        expect(await new FileMemoryStore(f.storePath).listOperations()).toEqual(f.operations);
        assertNoLegacyCalls(f);
        recordCompletion(seed, row, "throwing-getter", "realRefused", "raw-apply", "matrix", "none", "capture-before-observer");
      });
    });
  }
}

// The targeted regressions reach a successful real archive BEFORE asserting provenance. On the
// old shallow default, ordinary callers mutate the receipt, while inherited getters are omitted.
// Every declared skipped array is independently changed during listRecords' await and after return.
for (const row of SKIPPED) {
  for (const key of arrayKeys(row.descriptor)) {
    for (const placement of ["own-data", "prototype-changing"] as const) {
      for (const route of ["raw-apply", "capture-capture-apply"] as const) {
        it(`seed=focused action=${row.action} descriptor=${row.descriptor} branch=declared-skip disposition=skipped array=${key} placement=${placement} route=${route}`, async () => {
          const f = await fixture(row);
          const index = ROWS.indexOf(row);
          // Shape only the descriptor here: outer readiness gates may legitimately reread action
          // kind; this regression promises one read per descriptor field at each capture boundary.
          const item = generate(SEEDS[0], index, placement, f.context, true);
          if (placement === "prototype-changing") for (const array of item.arrays) Object.setPrototypeOf(array.value, null);
          const original = item.arrays.find((array) => array.key === key)!.value;
          const input = route === "raw-apply" ? item.plan : capture(capture(item.plan));
          const list = f.port.listRecords.bind(f.port);
          let observed = 0;
          f.port.listRecords = async (scope) => {
            const records = await list(scope);
            observed += 1;
            Array.prototype.push.call(original, `observer:${key}`);
            return records;
          };
          const receipt = await apply(input, f);
          expect(observed).toBe(1);
          await assertCommitted(f, row, receipt);
          // Phase one checks both live structure and independently serialized receipt after await.
          assertReceipt(receipt, item.expectedActions, f.context);
          const captured = ownField(receipt.plannedActions[1]!, "proposedMutation")!;
          dataOnly(captured, "skipped receipt mutation");
          for (const array of item.arrays) {
            expect(ownField(captured, array.key), array.key).not.toBe(array.value);
            expect(Object.isFrozen(ownField(captured, array.key)), array.key).toBe(true);
          }
          for (const field of item.tracker.counted) expect(item.tracker.reads.get(field), field).toBe(1);
          const atReturn = JSON.stringify(receipt);
          Array.prototype.push.call(original, `after-return:${key}`);
          // Phase two is not merely a single JSON assertion: retained structured provenance AND
          // fresh JSON must remain original after caller mutation, through both capture routes.
          assertReceipt(receipt, item.expectedActions, f.context);
          expect(JSON.stringify(receipt)).toBe(atReturn);
          recordCompletion(SEEDS[0], row, placement, "realSkipped", route, placement, key, "array-mutation");
        });
      }
    }
  }
  it(`seed=focused action=${row.action} descriptor=${row.descriptor} branch=prototype-only-optional disposition=skipped venue=real-file`, async () => {
    const f = await fixture(row);
    const item = generate(SEEDS[1], ROWS.indexOf(row), "own-data", f.context);
    const keys = ["metadata", "reviewerId", "reason"] as const;
    const previous = keys.map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
    let reads = 0;
    let captured: MemoryConsolidationPlan;
    try {
      for (const key of keys) Object.defineProperty(Object.prototype, key, { configurable: true,
        get() { reads += 1; throw new Error("OBJECT_PROTOTYPE_ONLY_OPTION_MUST_NOT_RUN"); } });
      captured = capture(item.plan);
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
        else Object.defineProperty(Object.prototype, key, descriptor);
      }
    }
    // Restore intrinsics synchronously before any assertion, await, or framework operation.
    const receipt = await apply(capture(captured), f);
    await assertCommitted(f, row, receipt);
    expect(reads).toBe(0);
    expect(ownField(captured, "metadata")).toBeUndefined();
    expect(ownField(captured, "reviewerId")).toBeUndefined();
    expect(ownField(captured, "reason")).toBeUndefined();
    expect(ownField(captured.actions[1]!, "metadata")).toBeUndefined();
    expect(ownField(captured.actions[1]!.proposedMutation, "metadata")).toBeUndefined();
    assertCapture(item, captured);
    assertReceipt(receipt, item.expectedActions, f.context);
    recordCompletion(SEEDS[1], row, "own-data", "realSkipped", "capture-capture-apply",
      "prototype-only-optional", "none", "prototype-only-optional");
  });
}
