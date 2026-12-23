/**
 * The shapes of memory consolidation and of the rest cycle: plans, receipts, rehearsals, applies, rollbacks and their
 * stores. `memory.ts` re-exports every one of them; import them from there.
 */
import type { JsonObject, MemoryKind, MemoryRecord } from "../types.js";
import type {
  MemoryConnector,
  MemorySnapshotBundle,
  MemorySnapshotBundleDiff,
  MemorySnapshotExportOptions,
  MemoryVersionSnapshot,
} from "./memory.js";

/** Planned consolidation work, from record writes and pruning to replay, review and index refresh. */
export type MemoryConsolidationActionKind =
  | "write_memory_record"
  | "archive_working_memory"
  | "replay_episode"
  | "promote_semantic_memory"
  | "promote_procedural_memory"
  | "prune_memory"
  | "review_conflict"
  | "refresh_retrieval_index";

/** Relative low, medium or high priority assigned to a consolidation action. */
export type MemoryConsolidationActionPriority = "low" | "medium" | "high";
/** Planning phase for review, replay, record mutation or retrieval-index work. */
export type MemoryConsolidationActionPhase = "review" | "replay" | "mutate" | "index";
/** Plan gate aggregate: ready, awaiting review or blocked. */
export type MemoryConsolidationPlanStatus = "ready" | "review_required" | "blocked";
/** A consolidation plan gate that passed, awaits review or failed. */
export type MemoryConsolidationGateStatus = "passed" | "pending" | "failed";
/** Review disposition supplied when issuing a consolidation receipt. */
export type MemoryConsolidationReviewStatus = "pending" | "approved" | "rejected";
/** Receipt eligibility: held for pending checks, ready to apply or blocked by failed checks. */
export type MemoryConsolidationReceiptStatus = "held" | "ready" | "blocked";
/** Receipt or rehearsal recommendation to hold, apply or block consolidation. */
export type MemoryConsolidationApplyDecision = "hold" | "apply" | "blocked";
/** A receipt check that passed, remains pending or failed. */
export type MemoryConsolidationReceiptCheckStatus = "passed" | "pending" | "failed";
/** Apply-rehearsal eligibility derived from its evidence and receipt checks. */
export type MemoryConsolidationApplyRehearsalStatus = "held" | "ready" | "blocked";
/** An apply-rehearsal check that passed, remains pending or failed. */
export type MemoryConsolidationApplyRehearsalCheckStatus = "passed" | "pending" | "failed";
/** Selects candidate evaluation only or an attempted restore when checks pass. */
export type MemoryConsolidationApplyMode = "dry_run" | "apply";
/** Apply outcome: dry-run ready, restored successfully or blocked by checks. */
export type MemoryConsolidationApplyStatus = "ready" | "applied" | "blocked";
/** An apply check that passed, remains pending or failed. */
export type MemoryConsolidationApplyCheckStatus = "passed" | "pending" | "failed";
/** Undo-rehearsal eligibility: held for pending checks, ready or blocked. */
export type MemoryConsolidationUndoRehearsalStatus = "held" | "ready" | "blocked";
/** An undo-rehearsal check that passed, remains pending or failed. */
export type MemoryConsolidationUndoRehearsalCheckStatus = "passed" | "pending" | "failed";
/** Selects rollback evaluation only or an attempted restore when checks pass. */
export type MemoryConsolidationRollbackApplyMode = "dry_run" | "apply";
/** Rollback outcome: dry-run ready, restored successfully or blocked by checks. */
export type MemoryConsolidationRollbackApplyStatus = "ready" | "applied" | "blocked";
/** A rollback-apply check that passed, remains pending or failed. */
export type MemoryConsolidationRollbackApplyCheckStatus = "passed" | "pending" | "failed";

/** Discriminated payload describing proposed record changes, replay, conflict review or index refresh. */
export type MemoryConsolidationProposedMutation =
  | {
      readonly kind: "add_record";
      readonly record: MemoryRecord;
      readonly preserveProvenance: boolean;
    }
  | {
      readonly kind: "archive_record";
      readonly recordId: string;
      readonly fromKind: MemoryKind;
      readonly targetKind: MemoryKind;
      readonly preserveProvenance: boolean;
    }
  | {
      readonly kind: "replay_record";
      readonly recordId: string;
      readonly outputArtifactKinds: readonly string[];
    }
  | {
      readonly kind: "promote_record_kind";
      readonly recordId: string;
      readonly fromKind: MemoryKind;
      readonly toKind: MemoryKind;
      readonly preserveProvenance: boolean;
    }
  | {
      readonly kind: "prune_record";
      readonly recordId: string;
      readonly reason: "expired" | "duplicate";
      readonly preserveTombstone: boolean;
    }
  | {
      readonly kind: "review_conflict_links";
      readonly linkIds: readonly string[];
      readonly recordIds: readonly string[];
      readonly blockIds: readonly string[];
      readonly missingEndpointIds: readonly string[];
    }
  | {
      readonly kind: "refresh_retrieval_index";
      readonly sourceActionIds: readonly string[];
      readonly recordIds: readonly string[];
      readonly blockIds: readonly string[];
    };

/**
 * Options for `createMemoryConsolidationPlanFromBundle`, which reads a snapshot bundle and proposes
 * consolidation actions (prune, archive, replay, promote, review conflicts) without changing
 * anything. Nothing is applied until a receipt and an apply call say so.
 */
export interface MemoryConsolidationOptions {
  /**
   * The plan's clock, as an ISO-8601 timestamp: record ages and expiry are measured against it.
   * Defaults to the current time. An unparseable value throws a `RangeError`.
   */
  readonly now?: string;
  /**
   * Age in milliseconds past which a `working` record (or one with no kind) gets an
   * `archive_working_memory` action. Must be a non-negative finite number.
   *
   * @default 86400000
   */
  readonly maxWorkingMemoryAgeMs?: number;
  /**
   * Age in milliseconds past which an `episodic` record (or one with no kind) at or above
   * `replayImportanceThreshold` gets a `replay_episode` action. Must be a non-negative finite number.
   *
   * @default 604800000
   */
  readonly maxEpisodicAgeMs?: number;
  /**
   * Importance at or below which a record counts as low importance, which lowers the priority of
   * its archive action. Must be between 0 and 1.
   *
   * @default 0.2
   */
  readonly lowImportanceThreshold?: number;
  /**
   * Minimum importance for an old episodic record to be proposed for replay. Must be between 0 and
   * 1.
   *
   * @default 0.75
   */
  readonly replayImportanceThreshold?: number;
  /**
   * When not `false`, records whose content duplicates another record get a `prune_memory` action.
   * Pass `false` to skip duplicate detection.
   *
   * @default true
   */
  readonly pruneDuplicateContent?: boolean;
  /** Reviewer recorded on the plan (and inherited by its receipt) and in its fingerprint. */
  readonly reviewerId?: string;
  /** Why the plan was made, recorded on the plan and in its fingerprint. */
  readonly reason?: string;
  /** Free-form JSON recorded on the plan and in its fingerprint. */
  readonly metadata?: JsonObject;
}

/**
 * Options for `createMemoryConsolidationPlanForRecordWrite`, which proposes one governed record
 * write as a consolidation plan so it goes through the receipt and apply path.
 */
export interface MemoryConsolidationRecordWritePlanOptions extends MemoryConsolidationOptions {
  /**
   * Id for the new record, used when the input has no id of its own. Defaults to
   * `mem_durable_<fingerprint of the bundle, the reason and the record>`: 24 hex digits of a sha256 that covers the record's orgId when it has one (or when any of its text holds a character outside the Basic Multilingual Plane, an emoji say), otherwise 8 hex digits.
   */
  readonly recordId?: string;
  /**
   * `createdAt` for the new record, used when the input has none. Defaults to the plan's `now`.
   */
  readonly recordCreatedAt?: string;
}

/** A proposed record paired with the consolidation plan that would add it and refresh retrieval. */
export interface MemoryConsolidationRecordWritePlan {
  readonly plan: MemoryConsolidationPlan;
  readonly record: MemoryRecord;
}

/** Planned work with dependencies, affected entity IDs, evidence references and an optional mutation payload. */
export interface MemoryConsolidationAction {
  readonly id: string;
  readonly kind: MemoryConsolidationActionKind;
  readonly phase: MemoryConsolidationActionPhase;
  readonly priority: MemoryConsolidationActionPriority;
  readonly label: string;
  readonly detail: string;
  readonly dependsOnActionIds: readonly string[];
  readonly recordIds: readonly string[];
  readonly blockIds: readonly string[];
  readonly linkIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly suggestedArtifactKinds: readonly string[];
  readonly proposedMutation?: MemoryConsolidationProposedMutation;
  readonly metadata?: JsonObject;
}

/** Named plan gate with its status, label and explanatory message. */
export interface MemoryConsolidationGate {
  readonly name: string;
  readonly status: MemoryConsolidationGateStatus;
  readonly label: string;
  readonly message: string;
}

/** Proposed actions and gates bound to a source bundle/snapshot, with rollback references and review context. */
export interface MemoryConsolidationPlan {
  readonly id: string;
  readonly fingerprint: string;
  readonly generatedAt: string;
  readonly sourceBundleId: string;
  readonly sourceSnapshotId: string;
  readonly status: MemoryConsolidationPlanStatus;
  readonly summary: JsonObject;
  readonly actions: readonly MemoryConsolidationAction[];
  readonly gates: readonly MemoryConsolidationGate[];
  readonly rollback: JsonObject;
  readonly reviewerId?: string;
  readonly reason?: string;
  readonly metadata?: JsonObject;
}

/** Named receipt eligibility check and the evidence references supporting its outcome. */
export interface MemoryConsolidationReceiptCheck {
  readonly name: string;
  readonly status: MemoryConsolidationReceiptCheckStatus;
  readonly label: string;
  readonly message: string;
  readonly evidenceRefs: readonly string[];
}

/**
 * Options for `createMemoryConsolidationReceipt`, which checks a plan and records whether it may be
 * applied: `ready` (apply), `held` (a check is pending) or `blocked` (a check failed).
 */
export interface MemoryConsolidationReceiptOptions {
  /** The receipt's `generatedAt`, as an ISO-8601 timestamp. Defaults to the current time. */
  readonly now?: string;
  /**
   * Id of the consolidation cycle this receipt belongs to. Defaults to `memconcycle_<fingerprint>`
   * of the plan id, source bundle id and source snapshot id.
   */
  readonly cycleId?: string;
  /** Who produced the receipt. Recorded on it and in its fingerprint. */
  readonly actorId?: string;
  /** Reviewer recorded on the receipt. When omitted, the plan's `reviewerId` is used. */
  readonly reviewerId?: string;
  /**
   * The operator's decision. `"approved"` clears pending plan gates and the operator-review check;
   * `"rejected"` fails the operator-review and conflict-evidence checks, so the receipt is blocked;
   * `"pending"` holds any plan with reviewable actions.
   *
   * @default "pending"
   */
  readonly reviewStatus?: MemoryConsolidationReviewStatus;
  /**
   * References to the review evidence (tickets, review ids). A plan with conflict actions needs at
   * least one, together with `reviewStatus: "approved"`, before it is ready. Duplicates are removed.
   *
   * @default []
   */
  readonly reviewEvidenceRefs?: readonly string[];
  /**
   * References to eval results that back the plan. Required only when `requireEvalEvidence` is
   * `true`. Duplicates are removed.
   *
   * @default []
   */
  readonly evalEvidenceRefs?: readonly string[];
  /**
   * When `true`, the receipt is held until `evalEvidenceRefs` is non-empty.
   *
   * @default false
   */
  readonly requireEvalEvidence?: boolean;
  /**
   * Retrieval impact statement recorded on the receipt. When omitted, one is derived from the plan's
   * actions and the eval evidence.
   */
  readonly retrievalImpact?: JsonObject;
  /**
   * Conflict impact statement recorded on the receipt. When omitted, one is derived from the plan's
   * conflict actions and the review evidence.
   */
  readonly conflictImpact?: JsonObject;
  /**
   * Retention impact statement recorded on the receipt. When omitted, one is derived from the plan's
   * write, archive, prune, replay and promotion counts.
   */
  readonly retentionImpact?: JsonObject;
  /** Free-form JSON recorded on the receipt and in its fingerprint. */
  readonly metadata?: JsonObject;
}

/** Review disposition and apply recommendation for a plan, including checks, impacts and rollback references. */
export interface MemoryConsolidationReceipt {
  readonly id: string;
  readonly fingerprint: string;
  readonly cycleId: string;
  readonly planId: string;
  readonly sourceBundleId: string;
  readonly sourceSnapshotId: string;
  readonly rollbackBundleId: string;
  readonly rollbackSnapshotId: string;
  readonly generatedAt: string;
  readonly status: MemoryConsolidationReceiptStatus;
  readonly reviewStatus: MemoryConsolidationReviewStatus;
  readonly applyDecision: MemoryConsolidationApplyDecision;
  readonly actorId?: string;
  readonly reviewerId?: string;
  readonly actions: readonly MemoryConsolidationAction[];
  readonly gates: readonly MemoryConsolidationGate[];
  readonly checks: readonly MemoryConsolidationReceiptCheck[];
  readonly reviewEvidenceRefs: readonly string[];
  readonly evalEvidenceRefs: readonly string[];
  readonly retrievalImpact: JsonObject;
  readonly conflictImpact: JsonObject;
  readonly retentionImpact: JsonObject;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

/**
 * Filter for listing consolidation receipts. Every field is optional; a receipt must match all the fields that
 * are set. Results are ordered oldest first.
 */
export interface MemoryConsolidationReceiptFilter {
  /** Keep only receipts whose `metadata.scheduleId` is this schedule. */
  readonly scheduleId?: string;
  /** Keep only receipts of this consolidation cycle. */
  readonly cycleId?: string;
  /** Keep only receipts of this plan. */
  readonly planId?: string;
  /** Keep only receipts built from this source snapshot bundle. */
  readonly sourceBundleId?: string;
  /** Keep only receipts built from this source snapshot. */
  readonly sourceSnapshotId?: string;
  /** Keep only receipts with this status: `held`, `ready` or `blocked`. */
  readonly status?: MemoryConsolidationReceiptStatus;
  /** Keep only receipts with this review status: `pending`, `approved` or `rejected`. */
  readonly reviewStatus?: MemoryConsolidationReviewStatus;
  /** Keep only receipts with this apply decision: `hold`, `apply` or `blocked`. */
  readonly applyDecision?: MemoryConsolidationApplyDecision;
  /** Keep only receipts recorded by this actor. */
  readonly actorId?: string;
  /** Keep only receipts reviewed by this reviewer. */
  readonly reviewerId?: string;
  /** Return only the most recent this many matching receipts. When omitted, every match is returned. */
  readonly limit?: number;
}

/** Asynchronous receipt persistence and lookup by ID, with filtered lists and latest-match retrieval. */
export interface MemoryConsolidationReceiptStore {
  save(receipt: MemoryConsolidationReceipt): Promise<MemoryConsolidationReceipt>;
  get(id: string): Promise<MemoryConsolidationReceipt | undefined>;
  latest(
    filter?: Omit<MemoryConsolidationReceiptFilter, "limit">,
  ): Promise<MemoryConsolidationReceipt | undefined>;
  list(filter?: MemoryConsolidationReceiptFilter): Promise<MemoryConsolidationReceipt[]>;
}

/** Named apply-rehearsal check with explanatory text and evidence references. */
export interface MemoryConsolidationApplyRehearsalCheck {
  readonly name: string;
  readonly status: MemoryConsolidationApplyRehearsalCheckStatus;
  readonly label: string;
  readonly message: string;
  readonly evidenceRefs: readonly string[];
}

/**
 * Options for `rehearseMemoryConsolidationApply`, the dry run between a receipt and a real apply.
 * The rehearsal is `ready` only when the receipt is apply-ready and every required evidence check
 * below passes. The three `require*` switches are ON unless set to `false`.
 */
export interface MemoryConsolidationApplyRehearsalOptions {
  /** The rehearsal's `generatedAt`, as an ISO-8601 timestamp. Defaults to the current time. */
  readonly now?: string;
  /** Who ran the rehearsal. Recorded on it and in its fingerprint. */
  readonly actorId?: string;
  /** Reviewer recorded on the rehearsal. When omitted, the receipt's `reviewerId` is used. */
  readonly reviewerId?: string;
  /**
   * More eval evidence, added to the receipt's own `evalEvidenceRefs` (duplicates removed).
   *
   * @default []
   */
  readonly evalEvidenceRefs?: readonly string[];
  /**
   * References to the dry-run, replay or operator rehearsal that was done.
   *
   * @default []
   */
  readonly rehearsalEvidenceRefs?: readonly string[];
  /**
   * Ids of the receipt's actions that were rehearsed. With `requireActionRehearsal`, every action
   * must be listed.
   *
   * @default []
   */
  readonly rehearsedActionIds?: readonly string[];
  /**
   * Hold the rehearsal until there is at least one eval evidence ref. Only `false` turns it off.
   *
   * @default true
   */
  readonly requireEvalEvidence?: boolean;
  /**
   * Hold the rehearsal until `rehearsalEvidenceRefs` is non-empty. Only `false` turns it off.
   *
   * @default true
   */
  readonly requireRehearsalEvidence?: boolean;
  /**
   * Hold the rehearsal until every receipt action is in `rehearsedActionIds`. Only `false` turns it
   * off.
   *
   * @default true
   */
  readonly requireActionRehearsal?: boolean;
  /** Free-form JSON recorded on the rehearsal and in its fingerprint. */
  readonly metadata?: JsonObject;
}

/** Evidence-based apply-readiness report; records rehearsed action IDs without executing those actions. */
export interface MemoryConsolidationApplyRehearsal {
  readonly id: string;
  readonly fingerprint: string;
  readonly generatedAt: string;
  readonly receiptId: string;
  readonly cycleId: string;
  readonly planId: string;
  readonly sourceBundleId: string;
  readonly sourceSnapshotId: string;
  readonly rollbackBundleId: string;
  readonly rollbackSnapshotId: string;
  readonly status: MemoryConsolidationApplyRehearsalStatus;
  readonly applyDecision: MemoryConsolidationApplyDecision;
  readonly actorId?: string;
  readonly reviewerId?: string;
  readonly checks: readonly MemoryConsolidationApplyRehearsalCheck[];
  readonly actions: readonly MemoryConsolidationAction[];
  readonly reviewEvidenceRefs: readonly string[];
  readonly evalEvidenceRefs: readonly string[];
  readonly rehearsalEvidenceRefs: readonly string[];
  readonly rehearsedActionIds: readonly string[];
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

/** Named candidate-application check with explanatory text and evidence references. */
export interface MemoryConsolidationApplyCheck {
  readonly name: string;
  readonly status: MemoryConsolidationApplyCheckStatus;
  readonly label: string;
  readonly message: string;
  readonly evidenceRefs: readonly string[];
}

/**
 * Input to `applyMemoryConsolidationReceipt`. It builds the candidate state from the receipt's
 * actions, runs the apply checks against the store's current state, and, in `apply` mode with
 * every check passed, restores the candidate into the store. Any check that has not passed makes
 * the result `blocked` and nothing is written.
 */
export interface MemoryConsolidationApplyOptions {
  /** The store to apply to. Its current state is exported and compared with `sourceBundle`. */
  readonly memory: MemoryConnector;
  /**
   * The organization the apply acts for. Any receipt record that names no `orgId` (planned by this version or saved by
   * an earlier one, and a durable `memory_write` step's too) takes this one, in any store. With none given, the apply is
   * blocked by `receipt_records_name_org`, nothing written, when the store holds a record that names an organization or
   * the connector's own `tenancy` is not `"single-org"` (`"multi-tenant"`, or no own field). Only an own data string
   * counts, and a getter is not called.
   */
  readonly identity?: { readonly orgId?: string };
  /**
   * Apply through a connector that does not declare `restoreChecksExpectedState`. Only an own data `true` counts. The
   * apply then relies on its re-read alone and a write landing before the restore can be lost; by default it is refused.
   */
  readonly allowUnfencedRestore?: boolean;
  /** The snapshot bundle the plan was made from. Must be the bundle the receipt names. */
  readonly sourceBundle: MemorySnapshotBundle;
  /** An apply-ready receipt (`status: "ready"`); a held or blocked receipt fails the checks. */
  readonly receipt: MemoryConsolidationReceipt;
  /**
   * The apply rehearsal for this receipt. Required unless `requireRehearsal` is `false`; a
   * rehearsal for a different receipt fails the checks.
   */
  readonly rehearsal?: MemoryConsolidationApplyRehearsal;
  /**
   * `"dry_run"` runs every check and returns the diff without writing (status `ready` or
   * `blocked`). `"apply"` also writes the candidate state when every check passes (status
   * `applied`). Any other value throws a `RangeError`.
   *
   * @default "dry_run"
   */
  readonly mode?: MemoryConsolidationApplyMode;
  /** The result's `generatedAt` and the apply time, as an ISO-8601 timestamp. Defaults to now. */
  readonly now?: string;
  /** Who applied it. Defaults to the rehearsal's, then the receipt's `actorId`. */
  readonly actorId?: string;
  /** Reviewer recorded on the result. Defaults to the rehearsal's, then the receipt's `reviewerId`. */
  readonly reviewerId?: string;
  /**
   * When not `false`, the apply is blocked until a ready rehearsal for this receipt is supplied.
   *
   * @default true
   */
  readonly requireRehearsal?: boolean;
  /**
   * When `true`, the store may have changed since `sourceBundle` was exported, as long as no record
   * an action targets changed or disappeared; the candidate is then built on the current state so
   * the unrelated new memory is kept. When not `true`, any drift blocks the apply.
   *
   * @default false
   */
  readonly allowSourceSnapshotDrift?: boolean;
  /**
   * When `true`, the result carries the full candidate bundle as `candidateBundle`.
   *
   * A later rollback uses that bundle as the expected current state. Without it, and without
   * `expectedCurrentBundle` on the rollback, the rollback's drift check stays pending and the rollback is
   * blocked unless it sets `allowCurrentStateDrift`. Set it when you may need to roll the apply back.
   *
   * @default false
   */
  readonly includeCandidateBundle?: boolean;
  /** Free-form JSON recorded on the result, its fingerprint and the restore operation. */
  readonly metadata?: JsonObject;
}

/** Candidate evaluation or application result, including checks, state diff and optional candidate/restored data. */
export interface MemoryConsolidationApplyResult {
  readonly id: string;
  readonly fingerprint: string;
  readonly generatedAt: string;
  readonly mode: MemoryConsolidationApplyMode;
  readonly status: MemoryConsolidationApplyStatus;
  readonly applied: boolean;
  readonly receiptId: string;
  readonly rehearsalId?: string;
  readonly cycleId: string;
  readonly planId: string;
  readonly sourceBundleId: string;
  readonly sourceSnapshotId: string;
  readonly currentBundleId: string;
  readonly currentSnapshotId: string;
  readonly candidateBundleId: string;
  readonly candidateSnapshotId: string;
  readonly rollbackBundleId: string;
  readonly rollbackSnapshotId: string;
  readonly actorId?: string;
  readonly reviewerId?: string;
  readonly checks: readonly MemoryConsolidationApplyCheck[];
  readonly actions: readonly MemoryConsolidationAction[];
  readonly diff: MemorySnapshotBundleDiff;
  readonly changedRecordIds: readonly string[];
  readonly prunedRecordIds: readonly string[];
  readonly noOpActionIds: readonly string[];
  readonly candidateBundle?: MemorySnapshotBundle;
  readonly restoredSnapshot?: MemoryVersionSnapshot;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

/** Named undo-readiness check with explanatory text and evidence references. */
export interface MemoryConsolidationUndoRehearsalCheck {
  readonly name: string;
  readonly status: MemoryConsolidationUndoRehearsalCheckStatus;
  readonly label: string;
  readonly message: string;
  readonly evidenceRefs: readonly string[];
}

/**
 * Options for `rehearseMemoryConsolidationUndo`, which proves a consolidation can be rolled back
 * before (or after) it is applied. The rehearsal is ready only when the receipt is apply-ready, its
 * rollback references exist and every required evidence check below passes.
 */
export interface MemoryConsolidationUndoRehearsalOptions {
  /** The rehearsal's `generatedAt`, as an ISO-8601 timestamp. Defaults to the current time. */
  readonly now?: string;
  /** Who ran the rehearsal. Recorded on it and in its fingerprint. */
  readonly actorId?: string;
  /** Reviewer recorded on the rehearsal and in its fingerprint. */
  readonly reviewerId?: string;
  /** Release this undo belongs to. Recorded on the rehearsal and in its fingerprint. */
  readonly releaseId?: string;
  /**
   * The apply result to undo. When given, it must be an `applied` result of this receipt, or the
   * rehearsal fails. When omitted, the rehearsal runs from the receipt alone (before any live
   * change) unless `requireAppliedResult` is `true`.
   */
  readonly applyResult?: MemoryConsolidationApplyResult;
  /**
   * References to release-level proof. Needed only when `requireReleaseEvidence` is `true`.
   *
   * @default []
   */
  readonly releaseEvidenceRefs?: readonly string[];
  /**
   * References to the dry run, replay or review that exercised the undo.
   *
   * @default []
   */
  readonly rehearsalEvidenceRefs?: readonly string[];
  /**
   * When `true`, the rehearsal is held until `applyResult` is supplied.
   *
   * @default false
   */
  readonly requireAppliedResult?: boolean;
  /**
   * When `true`, the rehearsal is held until `releaseEvidenceRefs` is non-empty.
   *
   * @default false
   */
  readonly requireReleaseEvidence?: boolean;
  /**
   * Hold the rehearsal until `rehearsalEvidenceRefs` is non-empty. Only `false` turns it off.
   *
   * @default true
   */
  readonly requireRehearsalEvidence?: boolean;
  /** Free-form JSON recorded on the rehearsal and in its fingerprint. */
  readonly metadata?: JsonObject;
}

/** Rollback-readiness report with receipt/release evidence; restorable indicates readiness, not an executed restore. */
export interface MemoryConsolidationUndoRehearsal {
  readonly protocol: "omega-memory-consolidation-undo-rehearsal/v0";
  readonly id: string;
  readonly fingerprint: string;
  readonly generatedAt: string;
  readonly receiptId: string;
  readonly cycleId: string;
  readonly planId: string;
  readonly sourceBundleId: string;
  readonly sourceSnapshotId: string;
  readonly rollbackBundleId: string;
  readonly rollbackSnapshotId: string;
  readonly status: MemoryConsolidationUndoRehearsalStatus;
  readonly restorable: boolean;
  readonly applyResultId?: string;
  readonly releaseId?: string;
  readonly actorId?: string;
  readonly reviewerId?: string;
  readonly releaseEvidenceRefs: readonly string[];
  readonly rehearsalEvidenceRefs: readonly string[];
  readonly checks: readonly MemoryConsolidationUndoRehearsalCheck[];
  readonly actions: readonly MemoryConsolidationAction[];
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

/** Named rollback-application check with explanatory text and evidence references. */
export interface MemoryConsolidationRollbackApplyCheck {
  readonly name: string;
  readonly status: MemoryConsolidationRollbackApplyCheckStatus;
  readonly label: string;
  readonly message: string;
  readonly evidenceRefs: readonly string[];
}

/**
 * Input to `applyMemoryConsolidationRollback`, which restores the pre-consolidation state from the
 * receipt's rollback bundle. It runs the rollback checks and, in `apply` mode with every check
 * passed, restores `rollbackBundle` into the store. Any check that has not passed makes the result
 * `blocked` and nothing is written. The `require*` switches default to the strict setting.
 */
export interface MemoryConsolidationRollbackApplyOptions {
  /** The store to roll back. Its current state is exported and compared. */
  readonly memory: MemoryConnector;
  /** As `MemoryConsolidationApplyOptions.allowUnfencedRestore`. */
  readonly allowUnfencedRestore?: boolean;
  /** The bundle to restore. Its bundle and snapshot ids must match the receipt's rollback references. */
  readonly rollbackBundle: MemorySnapshotBundle;
  /** The receipt whose consolidation is being rolled back. Must be apply-ready. */
  readonly receipt: MemoryConsolidationReceipt;
  /** The undo rehearsal for this receipt. Required unless `requireUndoRehearsal` is `false`. */
  readonly undoRehearsal?: MemoryConsolidationUndoRehearsal;
  /**
   * The apply result being undone. Required unless `requireAppliedResult` is `false`. Its
   * `candidateBundle`, when present, is used as `expectedCurrentBundle`.
   */
  readonly applyResult?: MemoryConsolidationApplyResult;
  /**
   * The state the store should be in now (normally the applied candidate bundle). Any difference
   * from the store's actual state fails the drift check unless `allowCurrentStateDrift` is `true`;
   * with neither this nor an apply result carrying a candidate bundle, the drift check is pending.
   */
  readonly expectedCurrentBundle?: MemorySnapshotBundle;
  /**
   * `"dry_run"` runs the checks and returns the diff without writing (status `ready` or `blocked`).
   * `"apply"` also restores the rollback bundle when every check passes (status `applied`). Any
   * other value throws a `RangeError`.
   *
   * @default "dry_run"
   */
  readonly mode?: MemoryConsolidationRollbackApplyMode;
  /** The result's `generatedAt` and the apply time, as an ISO-8601 timestamp. Defaults to now. */
  readonly now?: string;
  /** Who ran the rollback. Recorded on the result, its fingerprint and the restore operation. */
  readonly actorId?: string;
  /** Reviewer recorded on the result and its fingerprint. */
  readonly reviewerId?: string;
  /** Who approved the rollback. Recorded on the result and its fingerprint. */
  readonly approvedBy?: string;
  /**
   * References to the approval. Needed when `requireApprovalEvidence` is on (by default, in `apply`
   * mode).
   *
   * @default []
   */
  readonly approvalEvidenceRefs?: readonly string[];
  /** Release this rollback belongs to. Recorded on the result and its fingerprint. */
  readonly releaseId?: string;
  /**
   * References to release-level proof, recorded on the result.
   *
   * @default []
   */
  readonly releaseEvidenceRefs?: readonly string[];
  /**
   * References to rollback evidence (drills, replays), recorded on the result.
   *
   * @default []
   */
  readonly rollbackEvidenceRefs?: readonly string[];
  /**
   * When not `false`, the rollback is held until a ready undo rehearsal for this receipt is
   * supplied.
   *
   * @default true
   */
  readonly requireUndoRehearsal?: boolean;
  /**
   * When not `false`, the rollback is held until the apply result for this receipt is supplied.
   *
   * @default true
   */
  readonly requireAppliedResult?: boolean;
  /**
   * Hold the rollback until `approvalEvidenceRefs` is non-empty. When omitted, it is on in `apply`
   * mode and off in `dry_run` mode.
   */
  readonly requireApprovalEvidence?: boolean;
  /**
   * When `true`, the store may differ from `expectedCurrentBundle` (or no expected state may be
   * given) and the rollback still proceeds, overwriting memory written since the consolidation.
   *
   * @default false
   */
  readonly allowCurrentStateDrift?: boolean;
  /**
   * When `true`, the result carries the full current, rollback and expected-current bundles.
   *
   * @default false
   */
  readonly includeBundles?: boolean;
  /** Free-form JSON recorded on the result, its fingerprint and the restore operation. */
  readonly metadata?: JsonObject;
}

/** Versioned rollback evaluation/application result with drift checks, record changes and optional bundles. */
export interface MemoryConsolidationRollbackApplyResult {
  readonly protocol: "omega-memory-consolidation-rollback-apply/v0";
  readonly id: string;
  readonly fingerprint: string;
  readonly generatedAt: string;
  readonly mode: MemoryConsolidationRollbackApplyMode;
  readonly status: MemoryConsolidationRollbackApplyStatus;
  readonly applied: boolean;
  readonly receiptId: string;
  readonly undoRehearsalId?: string;
  readonly applyResultId?: string;
  readonly cycleId: string;
  readonly planId: string;
  readonly sourceBundleId: string;
  readonly sourceSnapshotId: string;
  readonly currentBundleId: string;
  readonly currentSnapshotId: string;
  readonly rollbackBundleId: string;
  readonly rollbackSnapshotId: string;
  readonly expectedCurrentBundleId?: string;
  readonly expectedCurrentSnapshotId?: string;
  readonly releaseId?: string;
  readonly actorId?: string;
  readonly reviewerId?: string;
  readonly approvedBy?: string;
  readonly approvalEvidenceRefs: readonly string[];
  readonly releaseEvidenceRefs: readonly string[];
  readonly rollbackEvidenceRefs: readonly string[];
  readonly checks: readonly MemoryConsolidationRollbackApplyCheck[];
  readonly actions: readonly MemoryConsolidationAction[];
  readonly diff: MemorySnapshotBundleDiff;
  readonly driftDiff?: MemorySnapshotBundleDiff;
  readonly restoredRecordIds: readonly string[];
  readonly revertedRecordIds: readonly string[];
  readonly removedRecordIds: readonly string[];
  readonly currentBundle?: MemorySnapshotBundle;
  readonly rollbackBundle?: MemorySnapshotBundle;
  readonly expectedCurrentBundle?: MemorySnapshotBundle;
  readonly restoredSnapshot?: MemoryVersionSnapshot;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

/** Options for `createMemoryConsolidationRollbackApplyProofReceipt`. */
export interface MemoryConsolidationRollbackApplyProofReceiptOptions {
  /** The proof receipt's timestamp. Defaults to the rollback result's `generatedAt`. */
  readonly generatedAt?: string;
  /**
   * Extra evidence references, by category. Each key is added to (or replaces) the categories the
   * receipt derives from the result: `consolidationReceipt`, `sourceBundle`, `currentBundle`,
   * `rollbackBundle`, `approval`, `release`, `rollback` and, when present, `undoRehearsal`,
   * `consolidationApply` and `expectedCurrentBundle`.
   */
  readonly evidenceRefs?: Readonly<Record<string, readonly string[]>>;
  /** Extra metadata merged over the metadata derived from the result. */
  readonly metadata?: JsonObject;
}

/**
 * Filter for listing consolidation rollback results. Every field is optional; a result must match all the
 * fields that are set. Results are ordered oldest first.
 */
export interface MemoryConsolidationRollbackApplyFilter {
  /** Keep only results for this consolidation receipt. */
  readonly receiptId?: string;
  /** Keep only results that used this undo rehearsal. */
  readonly undoRehearsalId?: string;
  /** Keep only results that roll back this apply result. */
  readonly applyResultId?: string;
  /** Keep only results recorded for this release. */
  readonly releaseId?: string;
  /** Keep only results of this mode: `dry_run` or `apply`. */
  readonly mode?: MemoryConsolidationRollbackApplyMode;
  /** Keep only results with this status: `ready`, `applied` or `blocked`. */
  readonly status?: MemoryConsolidationRollbackApplyStatus;
  /** Keep only results recorded by this actor. */
  readonly actorId?: string;
  /** Keep only results reviewed by this reviewer. */
  readonly reviewerId?: string;
  /** Keep only results approved by this approver. */
  readonly approvedBy?: string;
  /** Return only the most recent this many matching results. When omitted, every match is returned. */
  readonly limit?: number;
}

/** Asynchronous rollback-result persistence and lookup by ID, with filtered lists and latest-match retrieval. */
export interface MemoryConsolidationRollbackApplyStore {
  save(
    result: MemoryConsolidationRollbackApplyResult,
  ): Promise<MemoryConsolidationRollbackApplyResult>;
  get(id: string): Promise<MemoryConsolidationRollbackApplyResult | undefined>;
  latest(
    filter?: Omit<MemoryConsolidationRollbackApplyFilter, "limit">,
  ): Promise<MemoryConsolidationRollbackApplyResult | undefined>;
  list(
    filter?: MemoryConsolidationRollbackApplyFilter,
  ): Promise<MemoryConsolidationRollbackApplyResult[]>;
}

/** Whether scheduling was forced, has no prior run, elapsed its interval or is not yet due. */
export type MemoryConsolidationCycleDueReason =
  "forced" | "never_run" | "interval_elapsed" | "not_due";
/** Scheduled-cycle outcome: skipped, planned without a receipt, or the generated receipt status. */
export type MemoryConsolidationCycleStatus =
  "skipped" | "planned" | MemoryConsolidationReceiptStatus;
/** Rest-cycle recommendation state combining plan gates, available work and schedule timing. */
export type MemoryRestCyclePressureStatus =
  "idle" | "watch" | "due" | "review_required" | "blocked";

/** Scheduling decision with timestamp strings and interval, remaining and overdue durations in milliseconds. */
export interface MemoryConsolidationCycleDueState {
  readonly due: boolean;
  readonly reason: MemoryConsolidationCycleDueReason;
  readonly now: string;
  readonly intervalMs: number;
  readonly lastRunAt?: string;
  readonly nextRunAt?: string;
  readonly remainingMs: number;
  readonly overdueMs: number;
}

/**
 * Input to `runMemoryConsolidationCycle`, one scheduled "rest" pass: when the schedule is due it
 * exports a snapshot bundle, plans consolidation from it and (by default) writes a receipt. It never
 * applies anything; apply is a separate, gated step. When not due, it returns `skipped`.
 */
export interface MemoryConsolidationCycleOptions {
  /** The store to export and plan over. */
  readonly memory: MemoryConnector;
  /**
   * Where receipts are saved and the last run is read from. When given and `lastRunAt` is omitted,
   * the latest saved receipt for `scheduleId` sets the last run time. When omitted, nothing is saved.
   */
  readonly receiptStore?: MemoryConsolidationReceiptStore;
  /** Name of the schedule (trimmed; must be non-empty). Keys receipts and seeds the cycle id. */
  readonly scheduleId: string;
  /**
   * Minimum time between cycles, in milliseconds. Must be positive and finite.
   *
   * @default 86400000
   */
  readonly intervalMs?: number;
  /**
   * When the schedule last ran, as an ISO-8601 timestamp. When omitted (and no receipt store has
   * one), the cycle is due as `never_run`.
   */
  readonly lastRunAt?: string;
  /**
   * When `true`, run even if the interval has not elapsed.
   *
   * @default false
   */
  readonly force?: boolean;
  /**
   * The cycle's clock, as an ISO-8601 timestamp. Defaults to the current time. The plan and the receipt use it
   * too unless their own options set a time.
   */
  readonly now?: string;
  /** Actor recorded on the receipt, unless `receipt.actorId` is set. */
  readonly actorId?: string;
  /** Reviewer recorded on the plan and the receipt, unless they set their own. */
  readonly reviewerId?: string;
  /**
   * When not `false`, a receipt is created (and saved to `receiptStore`). With `false`, the cycle
   * stops at the plan and its status is `planned` or `blocked`.
   *
   * @default true
   */
  readonly createReceipt?: boolean;
  /**
   * When not `false`, the result carries the exported snapshot bundle.
   *
   * @default true
   */
  readonly includeBundle?: boolean;
  /**
   * Options for the snapshot export. Its label defaults to `<scheduleId>-memory-consolidation`, and
   * the schedule details are added to its metadata.
   */
  readonly snapshot?: MemorySnapshotExportOptions;
  /**
   * Options for the plan. `now` defaults to the cycle's clock and `reason` to
   * `scheduled memory consolidation cycle <scheduleId>`.
   */
  readonly plan?: MemoryConsolidationOptions;
  /**
   * Options for the receipt. Unlike a direct `createMemoryConsolidationReceipt` call,
   * `requireEvalEvidence` defaults to `true` here, so a scheduled receipt is held until eval evidence
   * is attached.
   */
  readonly receipt?: MemoryConsolidationReceiptOptions;
  /** Free-form JSON recorded on the cycle result (and on the receipt when `receipt.metadata` is unset). */
  readonly metadata?: JsonObject;
}

/** Scheduled planning outcome with due state and optional exported bundle, plan and receipt. */
export interface MemoryConsolidationCycleResult {
  readonly id: string;
  readonly fingerprint: string;
  readonly scheduleId: string;
  readonly generatedAt: string;
  readonly status: MemoryConsolidationCycleStatus;
  readonly dueState: MemoryConsolidationCycleDueState;
  readonly bundle?: MemorySnapshotBundle;
  readonly plan?: MemoryConsolidationPlan;
  readonly receipt?: MemoryConsolidationReceipt;
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}

/**
 * Options for `createMemoryRestCyclePressureFromBundle`, a read-only report of how much a bundle
 * needs a consolidation pass and whether its schedule is due. The plan options are passed through
 * to the plan it builds; nothing is saved or applied.
 */
export interface MemoryRestCyclePressureOptions extends MemoryConsolidationOptions {
  /** Schedule name recorded on the report and in its fingerprint. When omitted, none is recorded. */
  readonly scheduleId?: string;
  /**
   * Minimum time between cycles, in milliseconds, for the due check. Must be positive and finite.
   *
   * @default 86400000
   */
  readonly intervalMs?: number;
  /** When the schedule last ran (ISO-8601). When omitted, the schedule counts as never run, so due. */
  readonly lastRunAt?: string;
  /**
   * When `true`, the schedule counts as due whatever `lastRunAt` says.
   *
   * @default false
   */
  readonly force?: boolean;
}

/** Compact action summary retaining its phase, priority and affected record, block and link IDs. */
export interface MemoryRestCycleActionRef {
  readonly actionId: string;
  readonly kind: MemoryConsolidationActionKind;
  readonly phase: MemoryConsolidationActionPhase;
  readonly priority: MemoryConsolidationActionPriority;
  readonly label: string;
  readonly recordIds: readonly string[];
  readonly blockIds: readonly string[];
  readonly linkIds: readonly string[];
}

/** Versioned planning-pressure report with schedule state, action/gate counts and recommended next steps. */
export interface MemoryRestCyclePressure {
  readonly protocol: "omega-memory-rest-cycle-pressure/v0";
  readonly id: string;
  readonly fingerprint: string;
  readonly generatedAt: string;
  readonly sourceBundleId: string;
  readonly sourceSnapshotId: string;
  readonly scheduleId?: string;
  readonly status: MemoryRestCyclePressureStatus;
  readonly dueState: MemoryConsolidationCycleDueState;
  readonly plan: MemoryConsolidationPlan;
  readonly pressure: JsonObject;
  readonly actionCounts: JsonObject;
  readonly gateCounts: JsonObject;
  readonly topActions: readonly MemoryRestCycleActionRef[];
  readonly recommendedNextActions: readonly string[];
  readonly summary: JsonObject;
  readonly metadata?: JsonObject;
}
