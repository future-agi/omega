/**
 * memory-consolidation-apply.ts
 *
 * Protocol: omega-memory-consolidation-apply/v0
 *
 * GOVERNED, REVERSIBLE apply step for a rest-cycle consolidation plan.
 *
 * Position in the chain:
 *   pressure (read-only)
 *     → scheduler decides "due"   (memory-rest-cycle-scheduler.ts, Phase 2E)
 *     → APPLY (this module, Phase 2D)
 *
 * Invariants:
 * - Default DRY-RUN: `apply: true` must be explicitly passed to mutate the store.
 *   Dry-run is safe to call from any context (CI, test, preview) without risk.
 * - Fail-closed: a malformed plan, missing rollback capability, or plan whose
 *   status is not "ready" ⇒ no mutation, a `blocked` receipt.
 * - Deterministic: all IDs and timestamps are injected via `now` / `idFactory`.
 *   No Math.random() or wall-clock access at the call site.
 * - Atomic file-store helpers are imported from memory.ts; its original cited lines stay unchanged.
 *   Legacy ports retain their separate snapshot/per-action/automatic-rollback path.
 *
 * Store primitive note:
 *   Legacy ports compose exportSnapshot + restoreSnapshot through ConsolidationApplyPort.
 *   A batch-capable port instead checks the complete plan, captures the prior bundle, logs
 *   snapshot.create, and applies mutations under one write lock. It bypasses takePriorBundle.
 *   A stale plan is blocked before writes; other batch errors propagate without automatic restore
 *   because an I/O error may arrive after publication. A successful receipt retains an explicit
 *   rollback artifact captured from the authoritative state under that same lock.
 */

import type {
  MemoryConsolidationAction,
  MemoryConsolidationActionKind,
  MemoryConsolidationGate,
  MemoryConsolidationPlan,
  MemoryConsolidationProposedMutation,
  MemoryConsolidationRecordWrite,
  MemorySnapshotBundle
} from "./stores/memory.js";
import type { JsonObject, MemoryKind, MemoryRecord, MemoryScope } from "./types.js";
import { createId } from "./internal/id.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** Protocol discriminator carried by consolidation apply receipts. */
export const OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL =
  "omega-memory-consolidation-apply/v0" as const;

// ---------------------------------------------------------------------------
// Injected store-port interface
// ---------------------------------------------------------------------------

/**
 * Minimal capability port that the apply function needs from the memory store.
 *
 * The real `MemoryConnector` in memory.ts satisfies this shape:
 *   - `takePriorBundle`  → calls connector.exportSnapshot()
 *   - `restoreFromBundle` → calls connector.restoreSnapshot(bundle)
 *   - `putRecord`        → calls connector.put(record)
 *   - `deleteRecord`     → calls connector.delete(id)
 *   - `listRecords`      → calls connector.list()
 *
 * Callers that wrap a real `MemoryConnector` can build a thin adapter; the
 * in-memory fake in the test implements it directly.
 */
export interface ConsolidationApplyPort {
  /**
   * Export the FULL current state as a bundle (pre-apply snapshot).
   * Called once in legacy APPLY mode; atomic applyBatch supplies its own same-lock prior bundle.
   */
  takePriorBundle(label: string): Promise<MemorySnapshotBundle>;

  /**
   * Restore the store to the state captured in `bundle` (rollback).
   * Called during rollback; never during forward apply.
   */
  restoreFromBundle(bundle: MemorySnapshotBundle): Promise<void>;

  /**
   * Upsert a memory record. Used for promotions and archival re-writes.
   * Called only in APPLY mode.
   */
  putRecord(record: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> & { id: string }): Promise<MemoryRecord>;

  /**
   * Hard-delete a memory record by id. Used for prune_record mutations.
   * Called only in APPLY mode.
   */
  deleteRecord(id: string): Promise<boolean>;

  /**
   * Return all records currently in the store, optionally filtered by scope.
   * Used in dry-run to resolve record references from the plan without mutating.
   */
  listRecords(scope?: MemoryScope): Promise<MemoryRecord[]>;
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

/** Apply receipt outcome: dry run, applied mutations, preflight refusal or rollback. */
export type ConsolidationApplyOutcome =
  | "dry_run"          // plan analyzed, no mutations performed
  | "applied"          // mutations materialized successfully
  | "blocked"          // plan malformed / rollback unavailable — zero mutations
  | "rolled_back";     // aborted or a write failed part-way; the pre-apply snapshot was restored

/** Named apply check with a passed/failed status and human-readable label and message. */
export interface ConsolidationApplyCheck {
  readonly name: string;
  readonly status: "passed" | "failed";
  readonly label: string;
  readonly message: string;
}

/**
 * A serializable bundle of everything needed to undo the apply: the full
 * store snapshot taken just before mutations were written, plus lightweight
 * cross-reference metadata.
 */
export interface ConsolidationRollbackBundle {
  /** The snapshot bundle captured before mutations were applied. */
  readonly priorBundle: MemorySnapshotBundle;
  /** Plan id whose apply this bundle undoes. */
  readonly planId: string;
  /** The apply receipt id that produced this bundle. */
  readonly applyId: string;
  /** ISO-8601 timestamp of the snapshot. */
  readonly capturedAt: string;
}

/**
 * Receipt returned by every call to `applyConsolidation`.
 *
 * In DRY-RUN mode: `outcome === "dry_run"`, `rollbackBundle === undefined`,
 * and the store is untouched.
 *
 * In APPLY mode: `outcome === "applied"`, `rollbackBundle` is populated with
 * the pre-apply snapshot, and all mutations from `appliedActions` have been
 * written to the store.
 *
 * On preflight/stale-plan refusal: `outcome === "blocked"`, no rollbackBundle, and
 * zero mutations were performed (fail-closed).
 *
 * Legacy ports restore on abort/write failure and return rolled_back; restore failure throws.
 * Atomic ports block stale plans before writing, but propagate every other error without restore:
 * a rejected batch may already have committed. A successful commit stays applied after a late abort.
 */
export interface ConsolidationApplyReceipt {
  readonly protocol: typeof OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL;
  /** Unique id for this apply attempt. */
  readonly id: string;
  readonly planId: string;
  readonly sourceBundleId: string;
  readonly sourceSnapshotId: string;
  /** ISO-8601 timestamp at which this receipt was generated. */
  readonly generatedAt: string;
  readonly outcome: ConsolidationApplyOutcome;
  readonly applied: boolean;
  /** True when this was a dry-run (no mutations). */
  readonly isDryRun: boolean;
  /** Checks run before deciding to apply or block. */
  readonly checks: readonly ConsolidationApplyCheck[];
  /** All actions the plan proposed to apply (present in dry-run and apply). */
  readonly plannedActions: readonly MemoryConsolidationAction[];
  /** Actions actually materialized on the store (empty in dry-run / blocked). */
  readonly appliedActions: readonly MemoryConsolidationAction[];
  /**
   * Actions skipped because their mutation kind is recognized but a no-op (e.g. refresh_retrieval_index), and actions whose
   * write the store refused as a copy of a record deleted after the apply listed it: those are named in
   * `summary.skippedReasons` with the code `consolidation_copy_of_deleted`.
   */
  readonly skippedActionIds: readonly string[];
  /** Ids of records whose kind was promoted (procedural promotion). */
  readonly promotedRecordIds: readonly string[];
  /** Ids of records archived (moved to a lower-priority kind). */
  readonly archivedRecordIds: readonly string[];
  /** Ids of records pruned (hard-deleted). */
  readonly prunedRecordIds: readonly string[];
  /** Populated only in APPLY mode. Undefined in dry-run and blocked. */
  readonly rollbackBundle?: ConsolidationRollbackBundle;
  /** Why the apply was rolled back; present only when `outcome === "rolled_back"`. */
  readonly error?: string;
  /** Human-readable summary of what happened. */
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/** Plan, optional store port and execution metadata for consolidation; mutations require explicit apply opt-in. */
export interface ConsolidationApplyInput {
  /**
   * The plan to apply (from the scheduler's `proposedPlan`).
   * Must have `status === "ready"` or the apply is blocked.
   */
  readonly plan: MemoryConsolidationPlan;

  /**
   * The injected store port. Required when `apply: true` is set.
   * In dry-run mode the port is used only for read-only `listRecords`.
   * If omitted and `apply: true`, the call is blocked (fail-closed).
   */
  readonly store?: ConsolidationApplyPort;

  /**
   * Set to `true` to materialize mutations.  Default: `false` (dry-run).
   */
  readonly apply?: boolean;

  /**
   * ISO-8601 timestamp to use as `generatedAt` on the receipt.
   * Never reads wall-clock unless this is undefined (injected for determinism).
   */
  readonly now?: string;

  /**
   * Injected id factory. Defaults to a uuid-based function.
   * Override in tests for deterministic ids.
   */
  readonly idFactory?: (prefix: string) => string;

  /**
   * Optional actor metadata written into the rollback bundle metadata.
   */
  readonly actorId?: string;

  /** Free-form JSON recorded on the apply receipt. When omitted, the receipt has none. */
  readonly metadata?: JsonObject;

  /**
   * Legacy ports check the signal before the snapshot, before each action and after the last one; an
   * abort seen after the snapshot triggers a restore, and a failed restore throws. Atomic ports receive
   * the signal through `applyBatch`, and an abort error propagates with no automatic restore.
   * File-backed batches check it just before the publishing rename; an abort after that point may not
   * reject, and a successful rename publishes the batch whole. Other ports set their own cancellation
   * points. An abort after a batch has returned successfully does not undo it.
   */
  readonly signal?: AbortSignal;
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function isPlanReady(plan: MemoryConsolidationPlan): boolean {
  return plan.status === "ready";
}

function hasRollbackCapability(plan: MemoryConsolidationPlan): boolean {
  // The plan's rollback field is a JsonObject; it must be non-empty (have at
  // least one key) to signal that a rollback reference is present.
  return (
    plan.rollback !== null &&
    typeof plan.rollback === "object" &&
    Object.keys(plan.rollback).length > 0
  );
}

function hasMutableActions(plan: MemoryConsolidationPlan): boolean {
  return plan.actions.some((a) => isMutableKind(a.kind));
}

const MUTABLE_KINDS: ReadonlySet<MemoryConsolidationActionKind> = new Set([
  "archive_working_memory",
  "promote_semantic_memory",
  "promote_procedural_memory",
  "prune_memory",
  "write_memory_record",
  "replay_episode"
]);

const SKIPPABLE_KINDS: ReadonlySet<MemoryConsolidationActionKind> = new Set([
  "review_conflict",
  "refresh_retrieval_index"
]);

function isMutableKind(kind: MemoryConsolidationActionKind): boolean {
  return MUTABLE_KINDS.has(kind);
}

function isSkippableKind(kind: MemoryConsolidationActionKind): boolean {
  return SKIPPABLE_KINDS.has(kind);
}

// ---------------------------------------------------------------------------
// Core function
// ---------------------------------------------------------------------------

/**
 * Governed, reversible apply for a rest-cycle consolidation plan.
 *
 * Default: DRY-RUN — returns the planned mutations + rollback bundle shape
 * without writing anything (the store's `listRecords` may be called for
 * reference resolution but no mutations are performed).
 *
 * With `apply: true` and an injected `store`:
 *   1. Validates the plan (fail-closed on malformed / non-ready).
 *   2. Captures a pre-apply bundle (atomic ports do so under their mutation lock after plan checks).
 *   3. Materializes all mutable actions in dependency order.
 *   4. Returns the receipt + rollback bundle.
 *
 * Explicit rollback restores the captured records/blocks/links; the restore adds audit history.
 * For atomic ports, this is the state at lock acquisition, not an earlier unlocked observation.
 */
export async function applyConsolidation(
  input: ConsolidationApplyInput
): Promise<ConsolidationApplyReceipt> {
  const {
    plan,
    store,
    apply: shouldApply = false,
    now = new Date().toISOString(),
    idFactory = defaultIdFactory,
    actorId,
    metadata,
    signal
  } = memoryGovernanceIds("applyConsolidation", input); // S4c polish: its actorId through the one boundary, before the store is read

  const receiptId = idFactory("cnapply");
  const checks: ConsolidationApplyCheck[] = [];

  // --- Gate 1: plan status must be "ready" ----------------------------------
  const planReady = isPlanReady(plan);
  checks.push({
    name: "plan_status_ready",
    status: planReady ? "passed" : "failed",
    label: "Plan status is ready",
    message: planReady
      ? `Plan ${plan.id} is ready for apply.`
      : `Plan ${plan.id} has status "${plan.status}" — only "ready" plans may be applied.`
  });

  // --- Gate 2: rollback capability ------------------------------------------
  const rollbackCapable = hasRollbackCapability(plan);
  checks.push({
    name: "rollback_ref_present",
    status: rollbackCapable ? "passed" : "failed",
    label: "Rollback reference is present",
    message: rollbackCapable
      ? "Plan carries a non-empty rollback reference — apply is reversible."
      : "Plan rollback field is absent or empty — cannot guarantee reversibility; apply blocked."
  });

  // --- Gate 3: store required when apply:true --------------------------------
  const storePresent = !shouldApply || store !== undefined;
  checks.push({
    name: "store_injected",
    status: storePresent ? "passed" : "failed",
    label: "Store port is injected",
    message: storePresent
      ? shouldApply
        ? "Store port is present — mutations can proceed."
        : "Dry-run mode — store port not required."
      : "apply:true was set but no store was injected — blocked (fail-closed)."
  });

  // --- Gate 4: plan has at least one mutable action -------------------------
  const hasMutations = hasMutableActions(plan);
  checks.push({
    name: "mutable_actions_present",
    status: hasMutations ? "passed" : "failed",
    label: "Plan contains at least one mutable action",
    message: hasMutations
      ? `Plan has ${plan.actions.filter((a) => isMutableKind(a.kind)).length} mutable action(s).`
      : "Plan contains no mutable actions — nothing to apply; blocked as a precaution."
  });

  const allGatesPassed =
    planReady && rollbackCapable && storePresent && hasMutations;

  // --- BLOCKED path ----------------------------------------------------------
  if (!allGatesPassed) {
    return buildBlockedReceipt(receiptId, plan, now, checks, metadata);
  }

  // --- DRY-RUN path ----------------------------------------------------------
  if (!shouldApply) {
    return buildDryRunReceipt(receiptId, plan, now, checks, metadata);
  }

  // --- APPLY path ------------------------------------------------------------
  // store is guaranteed non-undefined here (gate 3 passed)
  const port = store!;

  if (signal?.aborted) {
    if (isConsolidationBatchApplyPort(port)) throw new Error(abortMessage(signal)); return buildRolledBackReceipt(receiptId, plan, now, checks, abortMessage(signal), undefined, metadata);
  }

  if (isConsolidationBatchApplyPort(port)) return applyConsolidationBatched(port, plan, { receiptId, now, checks, metadata, actorId, signal }); // Legacy Step A below.
  const priorBundle = await port.takePriorBundle(
    `pre-apply:${plan.id}:${receiptId}`
  );

  const rollbackBundle: ConsolidationRollbackBundle = {
    priorBundle,
    planId: plan.id,
    applyId: receiptId,
    capturedAt: now
  };

  // Step B: sort actions by dependency order then apply in sequence
  const sortedActions = topoSortActions(plan.actions);
  const appliedActions: MemoryConsolidationAction[] = [];
  const skippedActionIds: string[] = [];
  const promotedRecordIds: string[] = [];
  const archivedRecordIds: string[] = [];
  const prunedRecordIds: string[] = [];
  const skippedReasons: Record<string, string> = {};

  for (const action of sortedActions) {
    if (signal?.aborted) {
      return rollBackApply(port, rollbackBundle, receiptId, plan, now, checks, abortMessage(signal), metadata);
    }
    if (isSkippableKind(action.kind)) {
      skippedActionIds.push(action.id);
      continue;
    }

    if (!isMutableKind(action.kind)) {
      // unknown kind — skip safely
      skippedActionIds.push(action.id);
      continue;
    }

    if (!action.proposedMutation) {
      // mutable kind but no concrete mutation descriptor — skip
      skippedActionIds.push(action.id);
      continue;
    }

    const mutation = action.proposedMutation;
    let refusal: typeof CONSOLIDATION_COPY_OF_DELETED | undefined;
    try {
      refusal = await applyMutation(mutation, port, {
        promotedRecordIds,
        archivedRecordIds,
        prunedRecordIds
      });
    } catch (error) {
      return rollBackApply(port, rollbackBundle, receiptId, plan, now, checks, error instanceof Error ? error.message : String(error), metadata);
    }
    if (refusal !== undefined) {
      // Never a silent drop: the store kept the record deleted, so the action is skipped with the refusal's code.
      skippedActionIds.push(action.id);
      skippedReasons[action.id] = refusal;
      continue;
    }

    appliedActions.push(action);
  }

  if (signal?.aborted) {
    return rollBackApply(port, rollbackBundle, receiptId, plan, now, checks, abortMessage(signal), metadata);
  }

  return {
    protocol: OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL,
    id: receiptId,
    planId: plan.id,
    sourceBundleId: plan.sourceBundleId,
    sourceSnapshotId: plan.sourceSnapshotId,
    generatedAt: now,
    outcome: "applied",
    applied: true,
    isDryRun: false,
    checks,
    plannedActions: plan.actions,
    appliedActions,
    skippedActionIds,
    promotedRecordIds,
    archivedRecordIds,
    prunedRecordIds,
    rollbackBundle,
    summary: buildSummary({
      outcome: "applied",
      planId: plan.id,
      appliedCount: appliedActions.length,
      skippedCount: skippedActionIds.length,
      promotedCount: promotedRecordIds.length,
      archivedCount: archivedRecordIds.length,
      prunedCount: prunedRecordIds.length,
      actorId,
      skippedReasons
    }),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

// ---------------------------------------------------------------------------
// Rollback helper
// ---------------------------------------------------------------------------

/**
 * Restore the store to the pre-apply state captured in a rollback bundle.
 * Calls the port's `rollbackBatch` for a batch bundle with before-images (`beforeImageVersion`), else `port.restoreFromBundle` with the priorBundle.
 *
 * Restores the captured records, blocks and links, including the same-lock state for atomic apply.
 * This is not byte-for-byte restoration: the store preserves/adds operation-log audit history.
 */
export async function rollbackConsolidation(
  receipt: ConsolidationApplyReceipt,
  port: ConsolidationApplyPort
): Promise<{ restored: true; bundleId: string }> {
  if (!receipt.rollbackBundle) {
    throw new Error(
      `Cannot rollback receipt ${receipt.id}: no rollback bundle present ` +
      `(receipt outcome: ${receipt.outcome}).`
    );
  }
  await restoreConsolidationRollback(port, receipt.rollbackBundle); // a batch receipt's checked before-images, when the port can check them
  return { restored: true, bundleId: receipt.rollbackBundle.priorBundle.id };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Cryptographic default id factory; deterministic callers inject `idFactory` in tests. */
function defaultIdFactory(prefix: string): string {
  return createId(prefix);
}

function abortMessage(signal: AbortSignal): string {
  const reason: unknown = signal.reason;
  return `aborted: ${reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "the apply was aborted"}`;
}

/** Restore the pre-apply snapshot after an abort or a failed write. A failed restore is thrown with both errors. */
async function rollBackApply(
  port: ConsolidationApplyPort,
  bundle: ConsolidationRollbackBundle,
  id: string,
  plan: MemoryConsolidationPlan,
  now: string,
  checks: ConsolidationApplyCheck[],
  reason: string,
  metadata?: JsonObject
): Promise<ConsolidationApplyReceipt> {
  try {
    await port.restoreFromBundle(bundle.priorBundle);
  } catch (restoreError) {
    throw new Error(
      `consolidation apply ${id} failed (${reason}) and the rollback to snapshot ${bundle.priorBundle.id} also failed ` +
        `(${restoreError instanceof Error ? restoreError.message : String(restoreError)}); the store may be half-applied.`
    );
  }
  return buildRolledBackReceipt(id, plan, now, checks, reason, bundle, metadata);
}

function buildRolledBackReceipt(
  id: string,
  plan: MemoryConsolidationPlan,
  now: string,
  checks: ConsolidationApplyCheck[],
  reason: string,
  bundle: ConsolidationRollbackBundle | undefined,
  metadata?: JsonObject
): ConsolidationApplyReceipt {
  return {
    protocol: OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL,
    id,
    planId: plan.id,
    sourceBundleId: plan.sourceBundleId,
    sourceSnapshotId: plan.sourceSnapshotId,
    generatedAt: now,
    outcome: "rolled_back",
    applied: false,
    isDryRun: false,
    checks,
    plannedActions: plan.actions,
    appliedActions: [],
    skippedActionIds: [],
    promotedRecordIds: [],
    archivedRecordIds: [],
    prunedRecordIds: [],
    ...(bundle !== undefined ? { rollbackBundle: bundle } : {}),
    error: reason,
    summary: {
      message: `Apply rolled back — ${reason}. The store was restored to its pre-apply state.`,
      planId: plan.id,
      planStatus: plan.status
    },
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function buildBlockedReceipt(
  id: string,
  plan: MemoryConsolidationPlan,
  now: string,
  checks: ConsolidationApplyCheck[],
  metadata?: JsonObject
): ConsolidationApplyReceipt {
  const failedChecks = checks.filter((c) => c.status === "failed").map((c) => c.name).join(", ");
  return {
    protocol: OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL,
    id,
    planId: plan.id,
    sourceBundleId: plan.sourceBundleId,
    sourceSnapshotId: plan.sourceSnapshotId,
    generatedAt: now,
    outcome: "blocked",
    applied: false,
    isDryRun: false,
    checks,
    plannedActions: plan.actions,
    appliedActions: [],
    skippedActionIds: [],
    promotedRecordIds: [],
    archivedRecordIds: [],
    prunedRecordIds: [],
    summary: {
      message: `Apply blocked — failed gates: ${failedChecks || "(none passed)"}. Zero mutations performed.`,
      planId: plan.id,
      planStatus: plan.status
    },
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function buildDryRunReceipt(
  id: string,
  plan: MemoryConsolidationPlan,
  now: string,
  checks: ConsolidationApplyCheck[],
  metadata?: JsonObject
): ConsolidationApplyReceipt {
  const mutableActions = plan.actions.filter((a) => isMutableKind(a.kind));
  const skippedActionIds = plan.actions
    .filter((a) => isSkippableKind(a.kind) || (!isMutableKind(a.kind) && !isSkippableKind(a.kind)))
    .map((a) => a.id);

  const promotedCount = mutableActions.filter(
    (a) => a.kind === "promote_procedural_memory" || a.kind === "promote_semantic_memory"
  ).length;
  const archivedCount = mutableActions.filter((a) => a.kind === "archive_working_memory").length;
  const prunedCount = mutableActions.filter((a) => a.kind === "prune_memory").length;

  return {
    protocol: OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL,
    id,
    planId: plan.id,
    sourceBundleId: plan.sourceBundleId,
    sourceSnapshotId: plan.sourceSnapshotId,
    generatedAt: now,
    outcome: "dry_run",
    applied: false,
    isDryRun: true,
    checks,
    plannedActions: plan.actions,
    appliedActions: [],
    skippedActionIds,
    promotedRecordIds: [],
    archivedRecordIds: [],
    prunedRecordIds: [],
    // rollbackBundle is intentionally absent in dry-run
    summary: buildSummary({
      outcome: "dry_run",
      planId: plan.id,
      appliedCount: 0,
      skippedCount: skippedActionIds.length,
      promotedCount,
      archivedCount,
      prunedCount,
      plannedMutableCount: mutableActions.length
    }),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

interface SummaryInput {
  readonly outcome: ConsolidationApplyOutcome;
  readonly planId: string;
  readonly appliedCount: number;
  readonly skippedCount: number;
  readonly promotedCount: number;
  readonly archivedCount: number;
  readonly prunedCount: number;
  readonly actorId?: string | undefined;
  readonly plannedMutableCount?: number | undefined;
  /** Action id to the named, value-free code it was skipped for (only refusals; omitted from the summary when empty). */
  readonly skippedReasons?: Readonly<Record<string, string>> | undefined;
}

function buildSummary(input: SummaryInput): JsonObject {
  const {
    outcome,
    planId,
    appliedCount,
    skippedCount,
    promotedCount,
    archivedCount,
    prunedCount,
    actorId,
    plannedMutableCount,
    skippedReasons
  } = input;

  const base: JsonObject = {
    outcome,
    planId,
    appliedActionCount: appliedCount,
    skippedActionCount: skippedCount,
    promotedRecordCount: promotedCount,
    archivedRecordCount: archivedCount,
    prunedRecordCount: prunedCount
  };

  if (plannedMutableCount !== undefined) {
    base["plannedMutableActionCount"] = plannedMutableCount;
  }
  if (actorId !== undefined) {
    base["actorId"] = actorId;
  }
  if (skippedReasons !== undefined && Object.keys(skippedReasons).length > 0) {
    base["skippedReasons"] = { ...skippedReasons };
  }

  return base;
}

// ---------------------------------------------------------------------------
// Topological sort for dependency-ordered application
// ---------------------------------------------------------------------------

/**
 * Sorts actions so that an action appears after all its declared dependencies.
 * Handles cycles by treating cycle-members as a group (best effort).
 */
function topoSortActions(
  actions: readonly MemoryConsolidationAction[]
): MemoryConsolidationAction[] {
  const byId = new Map(actions.map((a) => [a.id, a]));
  const result: MemoryConsolidationAction[] = [];
  const visited = new Set<string>();
  const inStack = new Set<string>();

  function visit(id: string): void {
    if (visited.has(id)) return;
    if (inStack.has(id)) return; // cycle — skip to avoid infinite loop
    const action = byId.get(id);
    if (!action) return;

    inStack.add(id);
    for (const depId of action.dependsOnActionIds) {
      visit(depId);
    }
    inStack.delete(id);
    visited.add(id);
    result.push(action);
  }

  for (const action of actions) {
    visit(action.id);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Mutation dispatcher
// ---------------------------------------------------------------------------

interface MutationAccumulator {
  readonly promotedRecordIds: string[];
  readonly archivedRecordIds: string[];
  readonly prunedRecordIds: string[];
}

/**
 * Applies one mutation. Returns `consolidation_copy_of_deleted` when the store refused the write as a copy of a record
 * deleted after the listing (nothing was written), and undefined otherwise.
 */
async function applyMutation(
  mutation: MemoryConsolidationProposedMutation,
  port: ConsolidationApplyPort,
  acc: MutationAccumulator
): Promise<typeof CONSOLIDATION_COPY_OF_DELETED | undefined> {
  switch (mutation.kind) {
    case "promote_record_kind": {
      // Promote a record to a higher-fidelity memory kind
      const records = await port.listRecords();
      const record = records.find((r) => r.id === mutation.recordId);
      if (record && !await stillStored(port.putRecord(listedRecordWrite(record, {
          kind: mutation.toKind as MemoryKind,
          ...(mutation.preserveProvenance
            ? { metadata: { ...record.metadata, _provenance: { fromKind: mutation.fromKind, promotedAt: new Date().toISOString() } } }
            : {})
        })))) return CONSOLIDATION_COPY_OF_DELETED;
      if (record) acc.promotedRecordIds.push(mutation.recordId);
      break;
    }

    case "archive_record": {
      // Re-categorize a working memory record to a lower-pressure kind
      const records = await port.listRecords();
      const record = records.find((r) => r.id === mutation.recordId);
      if (record && !await stillStored(port.putRecord(listedRecordWrite(record, {
          kind: mutation.targetKind as MemoryKind,
          ...(mutation.preserveProvenance
            ? { metadata: { ...record.metadata, _provenance: { fromKind: mutation.fromKind, archivedAt: new Date().toISOString() } } }
            : {})
        })))) return CONSOLIDATION_COPY_OF_DELETED;
      if (record) acc.archivedRecordIds.push(mutation.recordId);
      break;
    }

    case "prune_record": {
      // Hard-delete expired or duplicate records
      await port.deleteRecord(mutation.recordId);
      acc.prunedRecordIds.push(mutation.recordId);
      break;
    }

    case "add_record": {
      // Write a new record (replay_episode output artifact)
      const { id, createdAt, updatedAt, ...rest } = mutation.record;
      await port.putRecord({ id, ...rest });
      break;
    }

    case "replay_record": {
      // Replay is a higher-order operation (re-narrates an episodic record);
      // in the apply layer we mark the record with a replay tag so the runtime
      // can handle narration on next retrieval. No hard delete.
      const records = await port.listRecords();
      const record = records.find((r) => r.id === mutation.recordId);
      if (record && !await stillStored(port.putRecord(listedRecordWrite(record, {
          tags: [...new Set([...record.tags, "replayed"])],
          metadata: {
            ...record.metadata,
            _replay: { requestedAt: new Date().toISOString(), outputArtifactKinds: [...mutation.outputArtifactKinds] }
          }
        })))) return CONSOLIDATION_COPY_OF_DELETED;
      break;
    }

    case "review_conflict_links":
    case "refresh_retrieval_index":
      // Handled as skipped by the caller — should not reach here.
      break;

    default: {
      // Exhaustiveness guard — unknown mutation kinds are skipped safely.
      const _exhaustive: never = mutation;
      void _exhaustive;
      break;
    }
  }
  return undefined;
}

// S4c polish: the receipt's actorId is a non-empty string or absent. At the end, so that no line above moves.
import { memoryGovernanceIds } from "./stores/memory-call-ids.js";


// Atomic file-store apply, appended so the legacy per-action statements keep their cited positions.
import {
  MemoryConsolidationStaleError,
  captureConsolidationBatchPlan,
  type MemoryConsolidationBatchOptions,
  type MemoryConsolidationBatchResult,
  type MemoryConsolidationBatchStep
} from "./stores/memory.js";
import { ownField } from "./internal/own-fields.js";

// A batch success MUST include the prior bundle captured inside the same publication lock.
export interface ConsolidationApplyPort {
  applyBatch?(
    plan: MemoryConsolidationPlan,
    steps: readonly MemoryConsolidationBatchStep[],
    options: MemoryConsolidationBatchOptions
  ): Promise<MemoryConsolidationBatchResult>;
}

/**
 * A consolidation apply port with a required `applyBatch` operation for a plan
 * and its mutation steps, returning the prior bundle and applied action and record IDs.
 */
export interface ConsolidationBatchApplyPort extends ConsolidationApplyPort {
  applyBatch(
    plan: MemoryConsolidationPlan,
    steps: readonly MemoryConsolidationBatchStep[],
    options: MemoryConsolidationBatchOptions
  ): Promise<MemoryConsolidationBatchResult>;
}

/**
 * Type guard that checks whether the port's `applyBatch` member is a function.
 * It does not validate the batch implementation or its result.
 */
export function isConsolidationBatchApplyPort(port: ConsolidationApplyPort): port is ConsolidationBatchApplyPort {
  return typeof ownField(port, "applyBatch") === "function";
}

interface ConsolidationBatchContext {
  readonly receiptId: string;
  readonly now: string;
  readonly checks: ConsolidationApplyCheck[];
  readonly metadata: JsonObject | undefined;
  readonly actorId: string | undefined;
  readonly signal: AbortSignal | undefined;
}

/** The existing transforms, but identifiers/descriptors are captured and records are read under lock. */
function consolidationBatchStep(
  actionId: string,
  mutation: MemoryConsolidationProposedMutation
): MemoryConsolidationBatchStep | undefined {
  switch (mutation.kind) {
    case "promote_record_kind": {
      const { recordId, toKind, fromKind, preserveProvenance } = mutation;
      return {
        actionId, kind: "promote_record_kind", recordId,
        transform: (record) => ({
          ...record, kind: toKind,
          ...(preserveProvenance ? {
            metadata: { ...ownField(record, "metadata"),
              _provenance: { fromKind, promotedAt: new Date().toISOString() } }
          } : {})
        })
      };
    }
    case "archive_record": {
      const { recordId, targetKind, fromKind, preserveProvenance } = mutation;
      return {
        actionId, kind: "archive_record", recordId,
        transform: (record) => ({
          ...record, kind: targetKind,
          ...(preserveProvenance ? {
            metadata: { ...ownField(record, "metadata"),
              _provenance: { fromKind, archivedAt: new Date().toISOString() } }
          } : {})
        })
      };
    }
    case "replay_record": {
      const recordId = mutation.recordId;
      const outputArtifactKinds = [...mutation.outputArtifactKinds];
      return {
        actionId, kind: "replay_record", recordId,
        transform: (record) => ({
          ...record, tags: [...new Set([...record.tags, "replayed"])],
          metadata: { ...ownField(record, "metadata"),
            _replay: { requestedAt: new Date().toISOString(), outputArtifactKinds: [...outputArtifactKinds] } }
        })
      };
    }
    case "prune_record":
      return { actionId, kind: "prune_record", recordId: mutation.recordId };
    case "add_record": {
      // As in applyMutation, insertion mints timestamps instead of trusting the plan's old ones.
      const { createdAt: _createdAt, updatedAt: _updatedAt, ...record } = mutation.record;
      return { actionId, kind: "add_record", record };
    }
    default:
      return undefined;
  }
}

async function applyConsolidationBatched(
  port: ConsolidationBatchApplyPort,
  givenPlan: MemoryConsolidationPlan,
  context: ConsolidationBatchContext
): Promise<ConsolidationApplyReceipt> {
  const { receiptId, now, checks, metadata, actorId, signal } = context;
  signal?.throwIfAborted();
  const plan = captureConsolidationBatchPlan(givenPlan);
  const sortedActions = topoSortActions(plan.actions);
  const steps: MemoryConsolidationBatchStep[] = [];
  for (const action of sortedActions) {
    signal?.throwIfAborted();
    if (isSkippableKind(action.kind) || !isMutableKind(action.kind)) continue;
    const mutation = ownField(action, "proposedMutation");
    if (!mutation) continue;
    const step = consolidationBatchStep(action.id, mutation);
    if (step !== undefined) steps.push(step);
  }
  signal?.throwIfAborted();
  // Keep the observer boundary, but neither authorize writes nor build proposed records from this list.
  await port.listRecords();
  signal?.throwIfAborted();
  let result: MemoryConsolidationBatchResult;
  try {
    result = await port.applyBatch(plan, steps, {
      snapshotLabel: `pre-apply:${plan.id}:${receiptId}`,
      ...(signal !== undefined ? { signal } : {})
    });
  } catch (error) {
    if (error instanceof MemoryConsolidationStaleError) {
      return buildBlockedReceipt(receiptId, plan, now, [...checks, {
        name: "plan_matches_store", status: "failed", label: "Plan matches the store",
        message: `${error.mismatches.join("; ")}; nothing was written.`
      }], metadata);
    }
    // rename may already have committed before syncDirectory/lock cleanup failed. Never overwrite
    // concurrent state with a guessed rollback or claim zero publication for an arbitrary rejection.
    throw error;
  }
  // A returned batch is committed. A signal aborted now cannot turn success into an implicit rollback.
  const rollbackBundle: ConsolidationRollbackBundle = {
    priorBundle: result.priorBundle, planId: plan.id, applyId: receiptId, capturedAt: now, ...consolidationBatchBeforeImages(result)
  };
  const appliedIds = new Set(result.appliedActionIds);
  const appliedActions = sortedActions.filter((action) => appliedIds.has(action.id));
  const skippedActionIds = sortedActions.filter((action) => !appliedIds.has(action.id)).map((action) => action.id);
  const { promotedRecordIds, archivedRecordIds, prunedRecordIds } = result;
  return {
    protocol: OMEGA_MEMORY_CONSOLIDATION_APPLY_PROTOCOL,
    id: receiptId,
    planId: plan.id,
    sourceBundleId: plan.sourceBundleId,
    sourceSnapshotId: plan.sourceSnapshotId,
    generatedAt: now,
    outcome: "applied",
    applied: true,
    isDryRun: false,
    checks,
    plannedActions: plan.actions,
    appliedActions,
    skippedActionIds,
    promotedRecordIds,
    archivedRecordIds,
    prunedRecordIds,
    rollbackBundle,
    summary: buildSummary({
      outcome: "applied", planId: plan.id,
      appliedCount: appliedActions.length, skippedCount: skippedActionIds.length,
      promotedCount: promotedRecordIds.length, archivedCount: archivedRecordIds.length,
      prunedCount: prunedRecordIds.length, actorId
    }),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

/** The code a store's refusal of a copy of a since-deleted record carries; the apply records it as a skip reason. */
const CONSOLIDATION_COPY_OF_DELETED = "consolidation_copy_of_deleted";

/**
 * The write a mutation makes from a record the apply listed: the record with `changes`, and its `createdAt` set explicitly,
 * so a store refuses the write when the record was deleted after the listing.
 */
function listedRecordWrite(record: MemoryRecord, changes: Partial<Pick<MemoryRecord, "kind" | "tags" | "metadata">>): MemoryConsolidationRecordWrite {
  return { ...record, ...changes, createdAt: record.createdAt };
}

/**
 * Awaits a `putRecord` of a record the apply listed: false when the store refused it because the record was deleted after
 * the listing (code `consolidation_copy_of_deleted`), so the deleted record stays deleted and is not counted as changed.
 */
async function stillStored(write: Promise<unknown>): Promise<boolean> {
  try {
    await write;
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && ownField(error, "code") === CONSOLIDATION_COPY_OF_DELETED) return false;
    throw error;
  }
}


// The rollback before-images of a batch apply, appended so that no cited line above moves.
import type { MemoryConsolidationTouchedRecord } from "./stores/memory.js";

export interface ConsolidationRollbackBundle {
  /** Set (to 1) on a batch apply's bundle that carries `batchId` and `touchedRecords`; absent on a legacy apply's. */
  readonly beforeImageVersion?: 1;
  /** The batch's id, as the store wrote it on each `record.consolidate` operation of the batch. */
  readonly batchId?: string;
  /**
   * Each record the batch transformed (archive, promote, replay), with its before-image, after-image and their SHA-256
   * digests, as the store recorded them at apply time. {@link rollbackConsolidation} hands them to the port's
   * `rollbackBatch`, which restores such a record's before-image without screening it only when the digests the store
   * object kept when it applied the batch, and the record's current copy, match them.
   */
  readonly touchedRecords?: readonly MemoryConsolidationTouchedRecord[];
}

export interface ConsolidationApplyPort {
  /**
   * Roll back a batch apply from its receipt's rollback bundle, checking `touchedRecords` against the digests the store
   * kept when it applied the batch (`rollbackFileMemoryConsolidationBatch` for a file store). When absent, or when the bundle has no
   * `beforeImageVersion`, {@link rollbackConsolidation} calls `restoreFromBundle` instead, which exempts nothing.
   */
  rollbackBatch?(rollbackBundle: ConsolidationRollbackBundle): Promise<unknown>;
}

/** The before-image fields of a batch result, copied onto its receipt's rollback bundle. */
function consolidationBatchBeforeImages(result: MemoryConsolidationBatchResult): Pick<ConsolidationRollbackBundle, "beforeImageVersion" | "batchId" | "touchedRecords"> {
  const version = ownField(result, "beforeImageVersion"), batchId = ownField(result, "batchId"), touchedRecords = ownField(result, "touchedRecords");
  return version === 1 && typeof batchId === "string" && Array.isArray(touchedRecords) ? { beforeImageVersion: 1, batchId, touchedRecords: [...touchedRecords] } : {};
}

/** A rollback through the port's checked `rollbackBatch` for a bundle with before-images, otherwise its plain restore. */
async function restoreConsolidationRollback(port: ConsolidationApplyPort, rollbackBundle: ConsolidationRollbackBundle): Promise<void> {
  const rollbackBatch = ownField(port, "rollbackBatch");
  if (ownField(rollbackBundle, "beforeImageVersion") !== undefined && typeof rollbackBatch === "function") {
    await rollbackBatch.call(port, rollbackBundle);
    return;
  }
  await port.restoreFromBundle(rollbackBundle.priorBundle);
}
