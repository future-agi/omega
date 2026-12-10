import type {
  ConsolidationApplyPort,
  FileMemoryStore,
  MemoryConsolidationGate,
  MemoryConsolidationPlan,
  MemoryRecord
} from "@omega/core";

/**
 * The shell's store port for `omega memory rest-cycle --apply`.
 *
 * Before this, the command applied only when a caller injected a port, and the CLI entry never did,
 * so `--apply` always produced a blocked receipt and changed nothing. This adapter binds the apply
 * step to the `--store` file.
 *
 * Legacy putRecord keeps ids for explicit writes/rollback; atomic applyBatch instead guards and
 * mutates the full plan under one file lock, capturing its rollback bundle inside that lock.
 * Legacy putRecord still uses the narrow single-record primitive described below.
 * `applyConsolidationWrite`: ids and `createdAt` kept, only `kind`, `tags` and `metadata` may change,
 * and one operation entry with the record's `memoryId` per write, so erasure can still redact it.
 * (An earlier version exported and restored a whole snapshot per record; every restore logged the
 * whole store's content with no `memoryId`, which grew the file and defeated `delete --verify`.)
 */
export function fileMemoryStoreConsolidationPort(store: FileMemoryStore): ConsolidationApplyPort {
  return {
    takePriorBundle: (label) => store.exportSnapshot({ label }),
    restoreFromBundle: async (bundle) => {
      await store.restoreSnapshot(bundle);
    },
    putRecord: (record) => store.applyConsolidationWrite(record),
    deleteRecord: (id) => store.delete(id),
    listRecords: (scope) => store.list(scope), applyBatch: (plan, steps, options) => applyFileMemoryConsolidationBatch(store, plan, steps, options), rollbackBatch: (rollbackBundle) => rollbackFileMemoryConsolidationBatch(store, rollbackBundle) // the store checks the batch's own before-images
  };
}

/**
 * The gates a named reviewer can attest from the shell. `operator_review_required` is exactly the
 * person-in-the-loop check; `retrieval_refresh_planned` is advisory. Conflict review stays pending
 * (resolve conflicts with `omega memory conflict resolve` first), and a FAILED gate is never lifted.
 */
const REVIEWER_ATTESTABLE_GATES: ReadonlySet<string> = new Set(["operator_review_required", "retrieval_refresh_planned"]);

/**
 * Record `--approved-by <reviewer>` on a rest-cycle plan: the attestable pending gates pass with the
 * reviewer named, and the plan's status is recomputed by the same law the store uses (any failed gate
 * ⇒ blocked, any pending gate ⇒ review_required, else ready). Pure; returns a new plan.
 */
export function approveRestCyclePlan(plan: MemoryConsolidationPlan, reviewer: string): MemoryConsolidationPlan {
  const gates: MemoryConsolidationGate[] = plan.gates.map((gate) =>
    gate.status === "pending" && REVIEWER_ATTESTABLE_GATES.has(gate.name)
      ? { ...gate, status: "passed", message: `Reviewed by ${reviewer}. ${gate.message}` }
      : gate
  );
  const status: MemoryConsolidationPlan["status"] = gates.some((gate) => gate.status === "failed")
    ? "blocked"
    : gates.some((gate) => gate.status === "pending")
      ? "review_required"
      : "ready";
  return { ...plan, gates, status, reviewerId: reviewer };
}

/**
 * Why a rest-cycle plan cannot be applied to the records a store holds now; `[]` when it can.
 *
 * A pressure file carries a plan computed from one snapshot, perhaps of another store (`--bundle`, an
 * other `--store`) or of this store before it changed. The apply step acts on whatever record now has
 * a planned id. The CLI preflight and locked atomic batch share the same rule:
 * every record an archive, promotion, prune or replay names must be in the store, an archived or
 * promoted record must still have the kind the plan saw (`working` when it has none), and a record the
 * plan adds must not be there yet. A plan that was already applied fails the kind check. Each entry
 * names an id, never content.
 */
export function restCyclePlanMismatches(plan: MemoryConsolidationPlan, records: readonly MemoryRecord[]): string[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  return consolidationPlanMismatches(plan, (id) => byId.get(id));


























}

// Shared guard and atomic capability; appended to retain the adapter's cited original line positions.
import { applyFileMemoryConsolidationBatch, consolidationPlanMismatches, rollbackFileMemoryConsolidationBatch } from "@omega/core";
