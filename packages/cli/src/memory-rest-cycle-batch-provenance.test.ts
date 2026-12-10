import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as core from "@omega/core";
import {
  FileMemoryStore,
  applyConsolidation,
  type ConsolidationApplyPort,
  type MemoryConsolidationAction,
  type MemoryConsolidationPlan
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileMemoryStoreConsolidationPort } from "./memory-rest-cycle-apply.js";
import { ownField } from "./own-fields.js";

const NOW = "2026-11-02T00:00:00.000Z";
let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-rest-cycle-batch-provenance-"));
  storePath = path.join(tmp, "memory.json");
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type ActionFields = Mutable<Required<MemoryConsolidationAction>>;
type PlanFields = Mutable<Required<MemoryConsolidationPlan>>;

// The caller declares each field through an accessor, either on its own object or on a
// deliberate Object.create prototype below Object.prototype. No getter is read by this setup.
function declaredFields<T extends object>(values: T, inherited: boolean) {
  const holder = Object.create(null) as object;
  const reads = new Map<keyof T, number>();
  for (const key of Object.keys(values) as Array<keyof T>) {
    Object.defineProperty(holder, key, {
      enumerable: !inherited,
      get() {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        return values[key];
      }
    });
  }
  return { value: (inherited ? Object.create(holder) : holder) as T, reads };
}

// Namespace probing avoids introducing a named-export compilation failure on the RED base.
// r6 already exports this helper; all expected RED assertions below are behavioral.
function capture(proposed: MemoryConsolidationPlan): MemoryConsolidationPlan {
  const helper = ownField(core, "captureConsolidationBatchPlan");
  if (typeof helper !== "function") throw new Error("captureConsolidationBatchPlan capability missing");
  return (helper as (plan: MemoryConsolidationPlan) => MemoryConsolidationPlan)(proposed);
}
function apply(proposed: MemoryConsolidationPlan, store: ConsolidationApplyPort) {
  return applyConsolidation({ plan: proposed, store, apply: true, now: NOW,
    idFactory: (prefix) => `${prefix}_mem20b_provenance` });
}
function json<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function fixture() {
  const store = new FileMemoryStore(storePath);
  const target = await store.put({ content: "Archive without losing library provenance.", scope: "workspace",
    workspaceId: "mem20b", kind: "working", importance: 0.3, tags: ["test"] });
  const source = await store.exportSnapshot({ label: "provenance-source" });
  const actionFields: ActionFields = {
    id: "archive", kind: "archive_working_memory", phase: "mutate", priority: "high",
    label: "Archive reviewed working memory", detail: "Retain the original source and review evidence.",
    dependsOnActionIds: [], recordIds: [target.id], blockIds: ["block_review_context"],
    linkIds: ["link_review_context"], evidenceRefs: ["review:mem20b-provenance"],
    suggestedArtifactKinds: ["archive_receipt"],
    proposedMutation: { kind: "archive_record", recordId: target.id, fromKind: "working",
      targetKind: "episodic", preserveProvenance: true },
    metadata: { provenance: { reviewer: "reviewer_mem20b", references: ["review:mem20b-provenance"] } }
  };
  const planFields: PlanFields = {
    id: "plan_mem20b_provenance", fingerprint: "fp_mem20b_provenance", generatedAt: NOW,
    sourceBundleId: source.id, sourceSnapshotId: source.snapshot.id, status: "ready",
    summary: { description: "Library provenance capture" }, actions: [actionFields],
    gates: [{ name: "operator_review_required", status: "passed", label: "Reviewed", message: "Approved in fixture." }],
    rollback: { bundleId: source.id, snapshotId: source.snapshot.id }, reviewerId: "reviewer_mem20b",
    reason: "Preserve declared library provenance", metadata: { provenance: { source: "library", review: "review:mem20b-provenance" } }
  };
  const expectedAction = json(actionFields);
  const expectedPlan = json(planFields);
  const port = fileMemoryStoreConsolidationPort(store);
  const snapshot = vi.spyOn(port, "takePriorBundle");
  const restore = vi.spyOn(port, "restoreFromBundle");
  const beforeOperations = await store.listOperations();
  return { store, target, source, actionFields, planFields, expectedAction, expectedPlan, port, snapshot, restore, beforeOperations };
}
function declaredPlan(f: Awaited<ReturnType<typeof fixture>>, inherited: boolean) {
  const action = declaredFields(f.actionFields, inherited);
  f.planFields.actions = [action.value];
  const plan = declaredFields(f.planFields, inherited);
  return { action, plan };
}
async function expectCommitted(f: Awaited<ReturnType<typeof fixture>>, receipt: Awaited<ReturnType<typeof apply>>) {
  expect(receipt.outcome).toBe("applied");
  expect(receipt.applied).toBe(true);
  expect(receipt.checks.map((check) => [check.name, check.status])).toEqual([
    ["plan_status_ready", "passed"], ["rollback_ref_present", "passed"],
    ["store_injected", "passed"], ["mutable_actions_present", "passed"]
  ]);
  const records = await new FileMemoryStore(storePath).list();
  const archived = records.find((record) => record.id === f.target.id);
  expect(archived).toBeDefined();
  if (archived === undefined) throw new Error("Missing committed archive");
  expect(ownField(archived, "kind")).toBe("episodic");
  expect(archived.content).toBe(f.target.content);
  expect(archived.createdAt).toBe(f.target.createdAt);
  expect(ownField(archived, "metadata")).toEqual({ _provenance: {
    fromKind: "working", archivedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
  } });
  expect(receipt.archivedRecordIds).toEqual([f.target.id]);
  expect(receipt.prunedRecordIds).toEqual([]);
  const rollback = ownField(receipt, "rollbackBundle");
  expect(rollback?.priorBundle.records.find((record) => record.id === f.target.id)).toEqual(f.target);
  expect((await new FileMemoryStore(storePath).listOperations()).slice(f.beforeOperations.length).map((operation) => operation.kind))
    .toEqual(["snapshot.create", "record.consolidate"]);
  expect(f.snapshot).not.toHaveBeenCalled();
  expect(f.restore).not.toHaveBeenCalled();
}
function expectReceiptProvenance(f: Awaited<ReturnType<typeof fixture>>, receipt: Awaited<ReturnType<typeof apply>>) {
  for (const view of [receipt, json(receipt)]) {
    expect(view.sourceBundleId).toBe(f.source.id);
    expect(view.sourceSnapshotId).toBe(f.source.snapshot.id);
    expect(view.plannedActions).toEqual([f.expectedAction]);
    expect(view.appliedActions).toEqual([f.expectedAction]);
  }
}

describe("atomic library receipt retains declared provenance", () => {
  it("commits a prototype-backed ready plan and preserves exact source and action fields in receipt JSON", async () => {
    const f = await fixture();
    const declared = declaredPlan(f, true);

    const receipt = await apply(declared.plan.value, f.port);

    await expectCommitted(f, receipt); // RED must reach a real successful archive, not fail a gate.
    expectReceiptProvenance(f, receipt); // r6 loses the required inherited source references.
  });

  it("keeps captured provenance when the observer mutates caller-backed fields before the lock", async () => {
    const f = await fixture();
    const declared = declaredPlan(f, true);
    const list = f.port.listRecords.bind(f.port);
    const recordIds = f.actionFields.recordIds as string[];
    const evidenceRefs = f.actionFields.evidenceRefs as string[];
    const actionMetadata = f.actionFields.metadata;
    let observed = false;
    f.port.listRecords = async (scope) => {
      const records = await list(scope);
      observed = true;
      f.planFields.sourceBundleId = "bundle_after_capture";
      f.planFields.sourceSnapshotId = "snapshot_after_capture";
      f.actionFields.label = "Label after capture";
      f.actionFields.detail = "Detail after capture";
      recordIds.push("not-a-captured-record");
      evidenceRefs.push("review:after-capture");
      actionMetadata["provenance"] = { reviewer: "after_capture" };
      f.actionFields.proposedMutation = { kind: "prune_record", recordId: f.target.id,
        reason: "Must not replace the captured archive", preserveTombstone: true } as unknown as ActionFields["proposedMutation"];
      return records;
    };

    const receipt = await apply(declared.plan.value, f.port);

    expect(observed).toBe(true);
    await expectCommitted(f, receipt);
    expectReceiptProvenance(f, receipt);
    expect(declared.plan.reads.get("sourceBundleId")).toBe(1);
    expect(declared.plan.reads.get("sourceSnapshotId")).toBe(1);
    expect(declared.action.reads.get("label")).toBe(1);
    // No blanket library-wide single-read assertion: outer readiness gates legitimately read
    // status, rollback and actions before capture. The helper-only test below bounds every field.
  });

  it("retains the ordinary own-field plan positive control through the real CLI port", async () => {
    const f = await fixture();

    const receipt = await apply(f.planFields, f.port);

    await expectCommitted(f, receipt);
    expectReceiptProvenance(f, receipt);
  });
});

describe("declared descriptor capture boundaries", () => {
  it.each(["prototype", "own-enumerable"] as const)("reads every %s declared field once and copies receipt arrays", async (placement) => {
    const f = await fixture();
    const declared = declaredPlan(f, placement === "prototype");

    const captured = capture(declared.plan.value);

    // Unlike applyConsolidation, this direct call has no earlier gate reads.
    for (const key of Object.keys(f.planFields) as Array<keyof PlanFields>) {
      expect(declared.plan.reads.get(key), `plan.${key}`).toBe(1);
    }
    for (const key of Object.keys(f.actionFields) as Array<keyof ActionFields>) {
      expect(declared.action.reads.get(key), `action.${key}`).toBe(1);
    }
    expect(json(captured)).toEqual(f.expectedPlan);
    expect(Object.getPrototypeOf(captured)).toBeNull();
    const action = captured.actions[0]!;
    expect(Object.getPrototypeOf(action)).toBeNull();
    expect(Object.isFrozen(captured)).toBe(true);
    expect(Object.isFrozen(captured.actions)).toBe(true);
    expect(Object.isFrozen(action)).toBe(true);
    for (const key of ["dependsOnActionIds", "recordIds", "blockIds", "linkIds", "evidenceRefs", "suggestedArtifactKinds"] as const) {
      expect(action[key]).not.toBe(f.actionFields[key]);
      expect(Object.isFrozen(action[key])).toBe(true);
    }
    // No caller-owned JSON is frozen or normalised: changing it later cannot rewrite the capture.
    f.planFields.summary["description"] = "Changed summary";
    f.planFields.rollback["bundleId"] = "changed-rollback";
    f.planFields.metadata["provenance"] = { source: "changed" };
    f.actionFields.metadata["provenance"] = { reviewer: "changed" };
    expect(json(captured)).toEqual(f.expectedPlan);
    const receipt = await apply(captured, f.port);
    await expectCommitted(f, receipt);
    expectReceiptProvenance(f, receipt);
  });

  it("ignores Object.prototype-only optional fields without losing the legitimate archive", async () => {
    const f = await fixture();
    const { metadata: _actionMetadata, ...archive } = f.actionFields;
    const { proposedMutation: _mutation, ...withoutMutation } = archive;
    const noDescriptor: MemoryConsolidationAction = { ...withoutMutation, id: "no-descriptor" };
    const { metadata: _planMetadata, reviewerId: _reviewer, reason: _reason, ...requiredPlan } = f.planFields;
    const proposed: MemoryConsolidationPlan = { ...requiredPlan, actions: [archive, noDescriptor] };
    const pollution = {
      metadata: { injected: "Object.prototype" }, reviewerId: "injected-reviewer", reason: "injected-reason",
      proposedMutation: { kind: "prune_record", recordId: f.target.id, reason: "Never authoritative", preserveTombstone: true }
    };
    const keys = Object.keys(pollution) as Array<keyof typeof pollution>;
    const previous = keys.map((key) => [key, Object.getOwnPropertyDescriptor(Object.prototype, key)] as const);
    let captured: MemoryConsolidationPlan;
    let optionalReads: unknown[];
    // Synchronous and isolated: restore the prototype before any await or framework assertion.
    try {
      for (const key of keys) Object.defineProperty(Object.prototype, key,
        { value: pollution[key], writable: true, configurable: true });
      captured = capture(proposed);
      optionalReads = [captured.metadata, captured.reviewerId, captured.reason,
        captured.actions[0]!.metadata, captured.actions[1]!.metadata, captured.actions[1]!.proposedMutation];
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor === undefined) Reflect.deleteProperty(Object.prototype, key);
        else Object.defineProperty(Object.prototype, key, descriptor);
      }
    }

    const receipt = await apply(captured, f.port);

    await expectCommitted(f, receipt);
    expect(optionalReads).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
    expect(Object.getPrototypeOf(captured)).toBeNull();
    for (const view of [receipt, json(receipt)]) {
      expect(view.sourceBundleId).toBe(f.source.id);
      expect(view.sourceSnapshotId).toBe(f.source.snapshot.id);
      expect(view.appliedActions).toEqual([archive]);
      expect(view.plannedActions).toEqual([archive, noDescriptor]);
      expect(view.skippedActionIds).toEqual(["no-descriptor"]);
      expect(ownField(view, "metadata")).toBeUndefined();
    }
    expect(JSON.stringify(receipt)).not.toContain("injected-");
    expect(JSON.stringify(receipt)).not.toContain("Never authoritative");
  });
});
