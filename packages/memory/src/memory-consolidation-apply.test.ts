/**
 * memory-consolidation-apply.test.ts
 *
 * Falsifiable controls (per spec):
 *  1. DRY-RUN (default) returns planned mutations + rollback-bundle shape;
 *     the fake store is UNCHANGED (zero writes).
 *  2. APPLY (apply:true) materializes promotions/archival on the fake store;
 *     restoring the rollback bundle returns the store to its prior state
 *     (round-trip reversibility).
 *  3. Malformed plan ⇒ fail-closed (no mutation, blocked receipt).
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  applyConsolidation,
  rollbackConsolidation,
  OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL,
  type ConsolidationApplyPort,
  type ConsolidationApplyReceipt
} from "./memory-consolidation-apply.js";
import type {
  MemoryConsolidationAction,
  MemoryConsolidationPlan,
  MemorySnapshotBundle,
  MemoryVersionSnapshot
} from "./stores/memory.js";
import type { MemoryRecord, MemoryScope, MemoryKind } from "./types.js";

// ---------------------------------------------------------------------------
// Fake in-memory store implementing ConsolidationApplyPort
// ---------------------------------------------------------------------------

class FakeConsolidationStore implements ConsolidationApplyPort {
  private records = new Map<string, MemoryRecord>();
  public takeCallCount = 0;
  public putCallCount = 0;
  public deleteCallCount = 0;
  public restoreCallCount = 0;

  seed(records: MemoryRecord[]): void {
    for (const r of records) {
      this.records.set(r.id, r);
    }
  }

  snapshot(): Map<string, MemoryRecord> {
    return new Map(this.records);
  }

  async takePriorBundle(label: string): Promise<MemorySnapshotBundle> {
    this.takeCallCount++;
    const records = Array.from(this.records.values());
    const snap: MemoryVersionSnapshot = {
      id: `memv_fake_${label}`,
      fingerprint: `fp_${label}`,
      label,
      generatedAt: new Date().toISOString(),
      records: records.map((r) => ({
        kind: "record" as const,
        id: r.id,
        updatedAt: r.updatedAt,
        fingerprint: `rec_fp_${r.id}`,
        citation: r.id
      })),
      blocks: [],
      stats: { recordCount: records.length }
    };
    return {
      id: `bundle_fake_${label}`,
      fingerprint: `bundle_fp_${label}`,
      exportedAt: new Date().toISOString(),
      snapshot: snap,
      records: records.map((r) => ({ ...r })),
      blocks: [],
      links: [],
      operations: []
    };
  }

  async restoreFromBundle(bundle: MemorySnapshotBundle): Promise<void> {
    this.restoreCallCount++;
    this.records = new Map(bundle.records.map((r) => [r.id, r]));
    this.putCallCount = 0;  // reset mutation counters to reflect clean restore
    this.deleteCallCount = 0;
  }

  async putRecord(
    record: Omit<MemoryRecord, "createdAt" | "updatedAt"> & { id: string }
  ): Promise<MemoryRecord> {
    this.putCallCount++;
    const saved: MemoryRecord = {
      ...record,
      createdAt: this.records.get(record.id)?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.records.set(record.id, saved);
    return saved;
  }

  async deleteRecord(id: string): Promise<boolean> {
    this.deleteCallCount++;
    return this.records.delete(id);
  }

  async listRecords(_scope?: MemoryScope): Promise<MemoryRecord[]> {
    return Array.from(this.records.values());
  }
}

// ---------------------------------------------------------------------------
// Plan builders
// ---------------------------------------------------------------------------

let actionSeq = 0;
function makeAction(
  overrides: Partial<MemoryConsolidationAction> = {}
): MemoryConsolidationAction {
  const id = `act_${++actionSeq}`;
  return {
    id,
    kind: "promote_procedural_memory",
    phase: "mutate",
    priority: "high",
    label: `action ${id}`,
    detail: "",
    dependsOnActionIds: [],
    recordIds: [],
    blockIds: [],
    linkIds: [],
    evidenceRefs: [],
    suggestedArtifactKinds: [],
    ...overrides
  };
}

function makePlan(
  overrides: Partial<MemoryConsolidationPlan> = {}
): MemoryConsolidationPlan {
  return {
    id: "plan_test_01",
    fingerprint: "plan_fp_01",
    generatedAt: "2026-06-12T00:00:00.000Z",
    sourceBundleId: "bundle_src_01",
    sourceSnapshotId: "snap_src_01",
    status: "ready",
    summary: { description: "test consolidation plan" },
    actions: [],
    gates: [],
    rollback: { bundleId: "bundle_rollback_01", snapshotId: "snap_rollback_01" },
    ...overrides
  };
}

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: `rec_${Math.random().toString(36).slice(2, 8)}`,
    scope: "workspace",
    kind: "working" as MemoryKind,
    content: "test working memory content",
    tags: ["test"],
    importance: 0.5,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides
  };
}

const FIXED_NOW = "2026-06-12T12:00:00.000Z";
let idSeq = 0;
const deterministicId = (prefix: string) => `${prefix}_det_${++idSeq}`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("memory-consolidation-apply / applyConsolidation", () => {

  // ─── CONTROL 1: DRY-RUN ──────────────────────────────────────────────────
  describe("control 1 — DRY-RUN (default): zero writes to the store", () => {
    let store: FakeConsolidationStore;
    let receipt: ConsolidationApplyReceipt;
    const workingRec = makeRecord({ id: "rec_working_01", kind: "working" });

    beforeEach(async () => {
      idSeq = 0;
      store = new FakeConsolidationStore();
      store.seed([workingRec]);

      const plan = makePlan({
        actions: [
          makeAction({
            id: "act_promote_01",
            kind: "promote_procedural_memory",
            proposedMutation: {
              kind: "promote_record_kind",
              recordId: workingRec.id,
              fromKind: "working",
              toKind: "procedural",
              preserveProvenance: true
            }
          }),
          makeAction({
            id: "act_archive_01",
            kind: "archive_working_memory",
            proposedMutation: {
              kind: "archive_record",
              recordId: workingRec.id,
              fromKind: "working",
              targetKind: "episodic",
              preserveProvenance: false
            }
          })
        ]
      });

      receipt = await applyConsolidation({
        plan,
        store,
        // NOTE: apply is NOT set — default dry-run
        now: FIXED_NOW,
        idFactory: deterministicId
      });
    });

    it("returns outcome='dry_run'", () => {
      expect(receipt.outcome).toBe("dry_run");
    });

    it("returns isDryRun=true", () => {
      expect(receipt.isDryRun).toBe(true);
    });

    it("sets applied=false", () => {
      expect(receipt.applied).toBe(false);
    });

    it("carries the protocol constant", () => {
      expect(receipt.protocol).toBe(OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL);
      expect(receipt.protocol).toBe("omega-memory-consolidation-apply/v0");
    });

    it("populates plannedActions from the plan", () => {
      expect(receipt.plannedActions).toHaveLength(2);
      expect(receipt.plannedActions.map((a) => a.id)).toContain("act_promote_01");
      expect(receipt.plannedActions.map((a) => a.id)).toContain("act_archive_01");
    });

    it("has empty appliedActions (zero mutations)", () => {
      expect(receipt.appliedActions).toHaveLength(0);
    });

    it("does NOT populate a rollbackBundle", () => {
      expect(receipt.rollbackBundle).toBeUndefined();
    });

    it("all checks pass (plan is valid)", () => {
      expect(receipt.checks.every((c) => c.status === "passed")).toBe(true);
    });

    it("store.takeCallCount === 0 (no snapshot taken)", () => {
      expect(store.takeCallCount).toBe(0);
    });

    it("store.putCallCount === 0 (zero writes)", () => {
      expect(store.putCallCount).toBe(0);
    });

    it("store.deleteCallCount === 0 (zero deletes)", () => {
      expect(store.deleteCallCount).toBe(0);
    });

    it("store records are unchanged after dry-run", async () => {
      const after = await store.listRecords();
      expect(after).toHaveLength(1);
      expect(after[0].id).toBe(workingRec.id);
      expect(after[0].kind).toBe("working");
    });

    it("summary reflects dry-run outcome and planned mutations", () => {
      expect(receipt.summary["outcome"]).toBe("dry_run");
      expect(receipt.summary["plannedMutableActionCount"]).toBe(2);
    });
  });

  // ─── CONTROL 2: APPLY + rollback round-trip ───────────────────────────────
  describe("control 2 — APPLY (apply:true) + rollback round-trip reversibility", () => {
    let store: FakeConsolidationStore;
    let receipt: ConsolidationApplyReceipt;
    let episodicRec: MemoryRecord;
    let prunableRec: MemoryRecord;
    let priorSnapshot: Map<string, MemoryRecord>;

    beforeEach(async () => {
      idSeq = 0;
      store = new FakeConsolidationStore();

      episodicRec = makeRecord({
        id: "rec_episodic_01",
        kind: "episodic",
        content: "Release decision after proof review.",
        tags: ["release"],
        importance: 0.88
      });
      prunableRec = makeRecord({
        id: "rec_prune_01",
        kind: "semantic",
        content: "Old endpoint (expired)",
        tags: ["expired"],
        importance: 0.1
      });

      store.seed([episodicRec, prunableRec]);
      // Capture the pre-apply state before calling apply
      priorSnapshot = store.snapshot();

      const plan = makePlan({
        actions: [
          makeAction({
            id: "act_promote_proc",
            kind: "promote_procedural_memory",
            proposedMutation: {
              kind: "promote_record_kind",
              recordId: episodicRec.id,
              fromKind: "episodic",
              toKind: "procedural",
              preserveProvenance: true
            }
          }),
          makeAction({
            id: "act_prune_01",
            kind: "prune_memory",
            proposedMutation: {
              kind: "prune_record",
              recordId: prunableRec.id,
              reason: "expired",
              preserveTombstone: false
            }
          }),
          makeAction({
            id: "act_refresh",
            kind: "refresh_retrieval_index",
            proposedMutation: {
              kind: "refresh_retrieval_index",
              sourceActionIds: ["act_promote_proc"],
              recordIds: [episodicRec.id],
              blockIds: []
            }
          })
        ]
      });

      receipt = await applyConsolidation({
        plan,
        store,
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId,
        actorId: "agent_test"
      });
    });

    it("returns outcome='applied'", () => {
      expect(receipt.outcome).toBe("applied");
    });

    it("sets applied=true", () => {
      expect(receipt.applied).toBe(true);
    });

    it("isDryRun=false", () => {
      expect(receipt.isDryRun).toBe(false);
    });

    it("populates the rollbackBundle with the prior bundle", () => {
      expect(receipt.rollbackBundle).toBeDefined();
      expect(receipt.rollbackBundle!.planId).toBe("plan_test_01");
      expect(receipt.rollbackBundle!.applyId).toBe(receipt.id);
      expect(receipt.rollbackBundle!.priorBundle).toBeDefined();
    });

    it("rollbackBundle.priorBundle contains the pre-apply records", () => {
      const bundleRecords = receipt.rollbackBundle!.priorBundle.records;
      const ids = bundleRecords.map((r) => r.id);
      expect(ids).toContain(episodicRec.id);
      expect(ids).toContain(prunableRec.id);
    });

    it("promotes the episodic record to procedural kind on the store", async () => {
      const afterRecords = await store.listRecords();
      const promoted = afterRecords.find((r) => r.id === episodicRec.id);
      expect(promoted).toBeDefined();
      expect(promoted!.kind).toBe("procedural");
    });

    it("records the promoted id in promotedRecordIds", () => {
      expect(receipt.promotedRecordIds).toContain(episodicRec.id);
    });

    it("hard-deletes the prunable record from the store", async () => {
      const afterRecords = await store.listRecords();
      const pruned = afterRecords.find((r) => r.id === prunableRec.id);
      expect(pruned).toBeUndefined();
    });

    it("records the pruned id in prunedRecordIds", () => {
      expect(receipt.prunedRecordIds).toContain(prunableRec.id);
    });

    it("skips refresh_retrieval_index (not a store-mutable action)", () => {
      expect(receipt.skippedActionIds).toContain("act_refresh");
    });

    it("stores a snapshot before apply (takeCallCount === 1)", () => {
      expect(store.takeCallCount).toBe(1);
    });

    it("summary reflects applied outcome", () => {
      expect(receipt.summary["outcome"]).toBe("applied");
      expect(receipt.summary["actorId"]).toBe("agent_test");
    });

    // --- ROLLBACK ROUND-TRIP -------------------------------------------------
    it("ROLLBACK: restores the store to the exact pre-apply state", async () => {
      // Confirm the apply changed the store
      const afterApply = await store.listRecords();
      const promotedAfter = afterApply.find((r) => r.id === episodicRec.id);
      expect(promotedAfter!.kind).toBe("procedural"); // apply confirmed

      // Now rollback
      const rollbackResult = await rollbackConsolidation(receipt, store);
      expect(rollbackResult.restored).toBe(true);
      expect(rollbackResult.bundleId).toContain("bundle_fake_");

      // Store should be identical to the pre-apply snapshot
      const afterRollback = await store.listRecords();
      const restoredRec = afterRollback.find((r) => r.id === episodicRec.id);
      expect(restoredRec).toBeDefined();
      expect(restoredRec!.kind).toBe("episodic"); // back to original

      // The pruned record is back
      const restoredPruned = afterRollback.find((r) => r.id === prunableRec.id);
      expect(restoredPruned).toBeDefined();
      expect(restoredPruned!.id).toBe(prunableRec.id);
    });

    it("ROLLBACK: restore call count increments", async () => {
      await rollbackConsolidation(receipt, store);
      expect(store.restoreCallCount).toBe(1);
    });

    it("ROLLBACK: record count after restore matches pre-apply record count", async () => {
      await rollbackConsolidation(receipt, store);
      const afterRollback = await store.listRecords();
      expect(afterRollback).toHaveLength(priorSnapshot.size);
    });
  });

  // ─── CONTROL 3: MALFORMED PLAN ⇒ FAIL-CLOSED ──────────────────────────────
  describe("control 3 — malformed plan ⇒ fail-closed (no mutation, blocked receipt)", () => {
    let store: FakeConsolidationStore;

    beforeEach(() => {
      idSeq = 0;
      store = new FakeConsolidationStore();
      store.seed([makeRecord({ id: "rec_safe_01", kind: "working" })]);
    });

    it("plan.status='blocked' ⇒ outcome='blocked', zero mutations", async () => {
      const plan = makePlan({ status: "blocked" });
      const receipt = await applyConsolidation({
        plan,
        store,
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId
      });
      expect(receipt.outcome).toBe("blocked");
      expect(receipt.applied).toBe(false);
      expect(store.putCallCount).toBe(0);
      expect(store.deleteCallCount).toBe(0);
      expect(store.takeCallCount).toBe(0);
    });

    it("plan.status='review_required' ⇒ outcome='blocked', zero mutations", async () => {
      const plan = makePlan({ status: "review_required" });
      const receipt = await applyConsolidation({
        plan,
        store,
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId
      });
      expect(receipt.outcome).toBe("blocked");
      expect(receipt.applied).toBe(false);
      expect(store.putCallCount).toBe(0);
      expect(store.takeCallCount).toBe(0);
    });

    it("empty rollback field ⇒ outcome='blocked'", async () => {
      const plan = makePlan({ rollback: {} }); // empty object
      const receipt = await applyConsolidation({
        plan,
        store,
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId
      });
      expect(receipt.outcome).toBe("blocked");
      expect(store.putCallCount).toBe(0);
    });

    it("plan with zero mutable actions ⇒ outcome='blocked'", async () => {
      const plan = makePlan({
        actions: [
          makeAction({
            id: "act_refresh_only",
            kind: "refresh_retrieval_index",
            proposedMutation: {
              kind: "refresh_retrieval_index",
              sourceActionIds: [],
              recordIds: [],
              blockIds: []
            }
          })
        ]
      });
      const receipt = await applyConsolidation({
        plan,
        store,
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId
      });
      expect(receipt.outcome).toBe("blocked");
      expect(store.takeCallCount).toBe(0);
      expect(store.putCallCount).toBe(0);
    });

    it("apply:true but no store injected ⇒ outcome='blocked'", async () => {
      const plan = makePlan({
        actions: [
          makeAction({
            id: "act_promote_no_store",
            kind: "promote_procedural_memory",
            proposedMutation: {
              kind: "promote_record_kind",
              recordId: "rec_safe_01",
              fromKind: "working",
              toKind: "procedural",
              preserveProvenance: false
            }
          })
        ]
      });
      const receipt = await applyConsolidation({
        plan,
        // store deliberately omitted
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId
      });
      expect(receipt.outcome).toBe("blocked");
      expect(receipt.applied).toBe(false);
      expect(receipt.rollbackBundle).toBeUndefined();
    });

    it("blocked receipt carries the failing check names", async () => {
      const plan = makePlan({ status: "blocked", rollback: {} });
      const receipt = await applyConsolidation({
        plan,
        store,
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId
      });
      const failedChecks = receipt.checks.filter((c) => c.status === "failed");
      expect(failedChecks.length).toBeGreaterThan(0);
      const failedNames = failedChecks.map((c) => c.name);
      expect(failedNames).toContain("plan_status_ready");
      expect(failedNames).toContain("rollback_ref_present");
    });

    it("blocked receipt has no rollbackBundle", async () => {
      const plan = makePlan({ status: "blocked" });
      const receipt = await applyConsolidation({
        plan,
        store,
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId
      });
      expect(receipt.rollbackBundle).toBeUndefined();
    });

    it("blocked receipt has empty appliedActions", async () => {
      const plan = makePlan({ status: "blocked" });
      const receipt = await applyConsolidation({
        plan,
        store,
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId
      });
      expect(receipt.appliedActions).toHaveLength(0);
    });
  });

  // ─── ADDITIONAL: rollbackConsolidation throws on non-apply receipt ────────
  describe("rollbackConsolidation safety", () => {
    it("throws when rollbackBundle is absent (dry-run receipt)", async () => {
      const store = new FakeConsolidationStore();
      store.seed([makeRecord({ id: "rec_x" })]);

      const plan = makePlan({
        actions: [makeAction({ kind: "promote_procedural_memory",
          proposedMutation: { kind: "promote_record_kind", recordId: "rec_x",
            fromKind: "working", toKind: "procedural", preserveProvenance: false } })]
      });
      const receipt = await applyConsolidation({ plan, store, now: FIXED_NOW, idFactory: deterministicId });

      await expect(rollbackConsolidation(receipt, store)).rejects.toThrow(
        /no rollback bundle present/i
      );
    });
  });

  // ─── ADDITIONAL: dependency ordering ────────────────────────────────────
  describe("dependency ordering — actions applied in topo order", () => {
    it("applies actions respecting dependsOnActionIds", async () => {
      const store = new FakeConsolidationStore();
      const rec1 = makeRecord({ id: "rec_dep_01", kind: "working" });
      const rec2 = makeRecord({ id: "rec_dep_02", kind: "working" });
      store.seed([rec1, rec2]);

      const appliedOrder: string[] = [];

      // Spy on putRecord to capture order
      const originalPut = store.putRecord.bind(store);
      store.putRecord = async (r) => {
        appliedOrder.push(r.id);
        return originalPut(r);
      };

      const plan = makePlan({
        actions: [
          makeAction({
            id: "act_dep_B",
            kind: "archive_working_memory",
            dependsOnActionIds: ["act_dep_A"], // B depends on A
            proposedMutation: {
              kind: "archive_record",
              recordId: rec2.id,
              fromKind: "working",
              targetKind: "episodic",
              preserveProvenance: false
            }
          }),
          makeAction({
            id: "act_dep_A",
            kind: "promote_procedural_memory",
            dependsOnActionIds: [], // no deps
            proposedMutation: {
              kind: "promote_record_kind",
              recordId: rec1.id,
              fromKind: "working",
              toKind: "procedural",
              preserveProvenance: false
            }
          })
        ]
      });

      await applyConsolidation({
        plan,
        store,
        apply: true,
        now: FIXED_NOW,
        idFactory: deterministicId
      });

      // A (rec_dep_01) should be applied before B (rec_dep_02)
      expect(appliedOrder.indexOf(rec1.id)).toBeLessThan(appliedOrder.indexOf(rec2.id));
    });
  });

  // ─── ADDITIONAL: protocol constant integrity ────────────────────────────
  describe("protocol constant", () => {
    it("is the correct string literal", () => {
      expect(OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL).toBe(
        "omega-memory-consolidation-apply/v0"
      );
    });
  });
});
