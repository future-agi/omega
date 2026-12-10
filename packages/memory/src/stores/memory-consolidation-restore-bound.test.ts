/**
 * Port round 4b: a consolidation apply or rollback tries its restore at most 3 times, also after S4c (ATTACK 9's bound,
 * memory-consolidation-durable-id-tenancy.test.ts:953, held without a clock).
 *
 * The bound lives in a WeakMap keyed by the options object of each retried call (memoryConsolidationRestoreRetry).
 * S4c (96da1995ef) made applyMemoryConsolidationReceipt and applyMemoryConsolidationRollback start with
 * `options = memoryGovernanceIds(..., options)`, a copy, so every retry looked its count up on a fresh object, found
 * none, and tried again: an apply re-checked without bound while another caller kept writing, and landed only once the
 * writer paused (ATTACK 9: 0 of 20 alone on a cloud VM at fe58ef201, 20 of 20 at 7368f77b2 and at ecad963bab).
 *
 * Here the store changes between every read of its records and the next, deterministically: no writer loop, no timer,
 * no wall clock. Before the fix (at 03996ec31) each case below fails: the apply re-checks until the store stops changing
 * (CHANGES reads later) and then lands. With it, the apply and the rollback each give up after exactly 3 tries with
 * store_unchanged_during_apply, write nothing, and read the store a bounded number of times.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryMemoryStore,
  applyMemoryConsolidationReceipt,
  applyMemoryConsolidationRollback,
  createMemoryConsolidationPlanForRecordWrite,
  createMemoryConsolidationReceipt,
  rehearseMemoryConsolidationApply,
  rehearseMemoryConsolidationUndo,
  type MemoryConsolidationPlan,
  type MemoryListOptions,
  type MemoryRecord,
  type MemoryScope
} from "./memory.js";

const NOW = "2030-01-01T00:00:00.000Z";
const REVIEW = { now: NOW, reviewerId: "op", reason: "policy sync" } as const;
const SHARED = { scope: "workspace", workspaceId: "default", agentId: "assistant", kind: "semantic" } as const;
const POLICY = { ...SHARED, orgId: "acme", content: "Refunds over 500 EUR need a second approver.", tags: ["policy"], importance: 0.9 };
const ACME = { ...SHARED, orgId: "acme", content: "Acme invoices close on the 25th.", tags: [], importance: 0.5 };
/** After this many reads of its records the store stops changing, so an unbounded apply still ends (and lands). */
const CHANGES = 60;

/** A store another caller writes to between every read of its records and the next: each `list` writes once after it reads. */
class EverChangingStore extends InMemoryMemoryStore {
  changing = false;
  lists = 0;
  writes = 0;
  restores = 0;
  override async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    const records = await super.list(scope, options);
    if (this.changing) {
      this.lists += 1;
      if (this.lists <= CHANGES) {
        await super.put({ ...SHARED, orgId: "globex", content: `import ${this.writes}`, tags: [], importance: 0.1 });
        this.writes += 1;
      }
    }
    return records;
  }
  override async restoreSnapshot(...args: Parameters<InMemoryMemoryStore["restoreSnapshot"]>): ReturnType<InMemoryMemoryStore["restoreSnapshot"]> {
    if (this.changing) this.restores += 1;
    return super.restoreSnapshot(...args);
  }
}

function approve(plan: MemoryConsolidationPlan) {
  const receipt = createMemoryConsolidationReceipt(plan, {
    now: NOW, actorId: "op", reviewerId: "op", reviewStatus: "approved", reviewEvidenceRefs: ["review:bound"], evalEvidenceRefs: ["eval:bound"], requireEvalEvidence: true
  });
  const rehearsal = rehearseMemoryConsolidationApply(receipt, {
    now: NOW, actorId: "op", reviewerId: "op", rehearsalEvidenceRefs: ["rehearsal:bound"], rehearsedActionIds: receipt.actions.map((action) => action.id)
  });
  return { receipt, rehearsal };
}
const imports = async (store: InMemoryMemoryStore) => (await store.list()).filter((record) => record.content.startsWith("import ")).length;
const failed = (checks: ReadonlyArray<{ readonly name: string; readonly status: string; readonly message?: string }>) => checks.filter((check) => check.status === "failed");

describe("port 4b: a consolidation apply or rollback gives up after 3 restore tries after S4c's governance-ids copy", () => {
  it("an apply on a store that changes between every read gives up after 3 tries, writes nothing and reads the store a bounded number of times", async () => {
    const store = new EverChangingStore({ embedder: null });
    await store.put(ACME);
    const bundle = await store.exportSnapshot({ label: "bound-apply", includeOperations: true });
    const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, POLICY, REVIEW);
    const { receipt, rehearsal } = approve(plan);
    store.changing = true;
    const result = await applyMemoryConsolidationReceipt({
      memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", allowSourceSnapshotDrift: true
    });
    store.changing = false;
    const conflict = failed(result.checks).find((check) => check.name === "store_unchanged_during_apply");
    expect({ applied: result.applied, failed: failed(result.checks).map((check) => check.name), restores: store.restores }).toEqual({
      applied: false, failed: ["store_unchanged_during_apply"], restores: 0
    });
    expect(conflict?.message).toContain("on each of 3 tries");
    // Bounded: a handful of reads per try, never CHANGES of them (an unbounded apply reads until the store stops changing).
    expect(store.lists).toBeLessThan(CHANGES / 4);
    expect(await imports(store)).toBe(store.writes);
    expect((await store.list()).some((record) => record.content === POLICY.content)).toBe(false);
  });

  it("a rollback on a store that changes between every read gives up after 3 tries the same way, and erases none of the writes", async () => {
    const store = new EverChangingStore({ embedder: null });
    await store.put(ACME);
    const bundle0 = await store.exportSnapshot({ label: "bound-rollback", includeOperations: true });
    const planned = createMemoryConsolidationPlanForRecordWrite(bundle0, POLICY, REVIEW);
    const { receipt, rehearsal } = approve(planned.plan);
    const applied = await applyMemoryConsolidationReceipt({
      memory: store, sourceBundle: bundle0, receipt, rehearsal, mode: "apply", now: NOW, actorId: "op", reviewerId: "op", includeCandidateBundle: true
    });
    expect(applied.applied).toBe(true);
    const undo = rehearseMemoryConsolidationUndo(receipt, {
      now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", applyResult: applied,
      releaseEvidenceRefs: ["rel:ok"], rehearsalEvidenceRefs: ["undo:ok"],
      requireAppliedResult: true, requireReleaseEvidence: true, requireRehearsalEvidence: true
    });
    store.changing = true;
    const rolledBack = await applyMemoryConsolidationRollback({
      memory: store, rollbackBundle: bundle0, receipt, undoRehearsal: undo, applyResult: applied, expectedCurrentBundle: applied.candidateBundle!,
      mode: "apply", now: NOW, actorId: "op", reviewerId: "op", releaseId: "rel", releaseEvidenceRefs: ["rel:ok"], rollbackEvidenceRefs: ["undo:ok"],
      approvedBy: "op", approvalEvidenceRefs: ["approval:ok"], allowCurrentStateDrift: true
    });
    store.changing = false;
    expect({ applied: rolledBack.applied, failed: failed(rolledBack.checks).map((check) => check.name), restores: store.restores })
      .toEqual({ applied: false, failed: ["store_unchanged_during_apply"], restores: 0 });
    expect(failed(rolledBack.checks).find((check) => check.name === "store_unchanged_during_apply")?.message).toContain("on each of 3 tries");
    expect(store.lists).toBeLessThan(CHANGES / 4);
    expect(await imports(store)).toBe(store.writes);
    expect((await store.list()).some((record) => record.id === planned.record.id)).toBe(true);
  });

  it("the caller's options object never carries a count, so the same options apply again once the store is still", async () => {
    const store = new EverChangingStore({ embedder: null });
    await store.put(ACME);
    const bundle = await store.exportSnapshot({ label: "bound-again", includeOperations: true });
    const { plan } = createMemoryConsolidationPlanForRecordWrite(bundle, POLICY, REVIEW);
    const { receipt, rehearsal } = approve(plan);
    const options = { memory: store, sourceBundle: bundle, receipt, rehearsal, mode: "apply" as const, now: NOW, actorId: "op", reviewerId: "op", allowSourceSnapshotDrift: true };
    store.changing = true;
    expect((await applyMemoryConsolidationReceipt(options)).applied).toBe(false);
    store.changing = false;
    const again = await applyMemoryConsolidationReceipt(options);
    expect({ applied: again.applied, failed: failed(again.checks).map((check) => check.name) }).toEqual({ applied: true, failed: [] });
    expect(await imports(store)).toBe(store.writes);
  });
});
