/**
 * Society dispatch over the durable work queue (Phase 5E.2 + 5E.5) - the queue's FIRST live consumer.
 *
 * WHY: Phase 3C shipped a durable work queue and Phase 5C a society scheduler, but nothing connected
 * them: society work had no deduplicated submission, no retry/dead-letter machinery, no budget
 * backpressure. This component wires the EXISTING kernels together via public surfaces only:
 *  - SUBMISSION (5E.2): at most one LIVE (queued/leased/done) queue item per work item, keyed by
 *    `society:{societyId}:{workItemId}` (a double submit against a live item is a dedup READ, the queue's 3C.2 law; failed/dead release the key);
 *    `tenantId = societyId` for cross-society fairness; an assigned item carries its member's process id.
 *  - DISPATCH: a queue lease resolves to a society assignment THROUGH the scheduler's own `assign`
 *    path. This component keeps NO assignment table of its own.
 *  - SETTLEMENT: two-phase, honestly - society transition first, queue settle second, no atomicity
 *    claimed. Rationale on {@link SocietyDispatch.completeDispatch}.
 *  - BUDGET PRESSURE (5E.5): {@link createSocietyBudgetPressure} closes the queue's 3C.5 `pressureOf`
 *    seam with REAL kernel state (`firstBudgetBreach` on the live assignee's budget/spend).
 *  - ORPHANED-WORK SWEEP: leases this society bound whose member is terminal/unknown/orphaned (composed
 *    READ-ONLY with `kernel.listOrphans`) are failed back; a lease it never bound is left to the visibility timeout.
 *
 * @module harness-os/runtime/society-dispatch
 */

import { randomUUID } from "node:crypto";

import { nowIso as defaultNowIso } from "../../id.js";
import { maskedEventErrorText } from "../../known-value-error-text.js";
import type { JsonObject } from "../../types.js";
import type { AgentProcessKernel } from "../../harness-os-process-kernel.js";
import type {
  EnqueueWorkResult,
  LeasedWork,
  WorkPressurePort,
  WorkPressureSignal,
  WorkQueue,
  WorkQueueItem,
  WorkQueueItemPriority,
  WorkQueueTimeOptions
} from "../../harness-os-process-queue.js";
import type { Assignment, SocietyScheduler, SocietyWorkItemInput } from "../../harness-os-society-scheduler.js";
import { firstBudgetBreach } from "../process/budget.js";
import { TERMINAL_STATUSES } from "../process/lifecycle.js";
import { pickAssigneeMember } from "../society/member-selection.js";

/** The queue `kind` under which every society work item travels (routing key for workers/pressure). */
export const SOCIETY_WORK_KIND = "society-work";

/** The valid queue priorities, used to validate a work item's DECLARED priority fail-closed. */
const PRIORITIES: readonly WorkQueueItemPriority[] = ["critical", "high", "normal", "low"];
const NOT_THROTTLED: WorkPressureSignal = { throttled: false };

/** Machine-readable error codes for the dispatch seam itself (kernel errors pass through typed). */
export type SocietyDispatchErrorCode = "invalid_work" | "foreign_item" | "member_unavailable" | "lease_not_found" | "stale_lease";

/** Typed error for dispatch-seam failures. Queue/scheduler/kernel errors propagate as their own types. */
export class SocietyDispatchError extends Error {
  readonly code: SocietyDispatchErrorCode;
  readonly details?: JsonObject;
  constructor(code: SocietyDispatchErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.name = "SocietyDispatchError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** The deterministic idempotency key for one society work item: double submits dedup on this while the item is queued/leased/done. */
export function societyWorkIdempotencyKey(societyId: string, workItemId: string): string {
  return `society:${societyId}:${workItemId}`;
}

/** Input to {@link SocietyDispatch.submitWork}: the society work item plus queue-side knobs. */
export interface SubmitSocietyWorkInput {
  readonly workItem: SocietyWorkItemInput;
  /** Explicit priority; when absent, the work item's declared `metadata.priority` is mapped (else `normal`). */
  readonly priority?: WorkQueueItemPriority;
  /** Queue retry budget for this item. Defaults to the queue's default. */
  readonly maxAttempts?: number;
  /** Earliest lease instant (epoch ms) for scheduled society work. */
  readonly notBefore?: number;
}

/**
 * The fencing token of a dispatch lease: a random nonce minted for the lease, and the member and the assignment
 * episode the lease was bound to once it was recorded. A lease settles only while the work item's open assignment is
 * still this one.
 */
export interface SocietyDispatchFence {
  /** Random nonce minted before the lease was recorded; stored on the leased item as `leaseFence.nonce`. */
  readonly nonce: string;
  readonly memberId: string;
  readonly assignmentId: string;
}

/** A successful dispatch: the queue lease plus the society assignment it resolved to. */
export interface SocietyDispatchGrant {
  readonly lease: LeasedWork;
  readonly assignment: Assignment;
  /** The fencing token bound to this lease. */
  readonly fence: SocietyDispatchFence;
  readonly dispatchedAt: string;
}

/** How a dispatched unit of work ended, as reported by the worker holding the lease. */
export type SocietyDispatchOutcome =
  | {
    readonly result: "completed";
    readonly evidenceRefs?: readonly string[];
    /** Recorded on the done queue item as its `result` (a society run records the artifact and its digest). */
    readonly output?: JsonObject;
  }
  | { readonly result: "failed"; readonly error: string; readonly retryable?: boolean; readonly retryInMs?: number };

/** Options for deferring a dispatch without consuming retry attempts. */
export interface SocietyDispatchDeferOptions extends WorkQueueTimeOptions {
  readonly retryInMs?: number;
}

/** Result of {@link SocietyDispatch.completeDispatch}. `assignment` is absent when no episode is open. */
export interface SocietyDispatchSettlement {
  readonly item: WorkQueueItem;
  readonly assignment?: Assignment;
  readonly settledAt: string;
}

/** Result of {@link SocietyDispatch.sweepOrphanedWork}. */
export interface SocietyDispatchSweepReport {
  /** Items the queue's own expiry sweep returned to `queued`/`dead` first. */
  readonly expired: readonly WorkQueueItem[];
  /** Leases this society bound that were failed: stale, or their member is terminal, unknown, or orphaned. */
  readonly failed: readonly WorkQueueItem[];
  readonly sweptAt: string;
}

/** Dependencies for {@link createSocietyDispatch}. All three kernels are used via public surfaces only. */
export interface SocietyDispatchDeps {
  readonly queue: WorkQueue;
  readonly society: SocietyScheduler;
  readonly processes: AgentProcessKernel;
  /** ISO clock for the receipts this component stamps; defaults to the shared `nowIso`. */
  readonly nowIso?: () => string;
}

/** Dependencies for {@link createSocietyBudgetPressure} (the queue's 3C.5 `pressureOf` port). */
export interface SocietyBudgetPressureDeps {
  readonly processes: AgentProcessKernel;
  readonly society: SocietyScheduler;
  /** Backoff (ms) applied to a throttled pick. When absent, the queue's `defaultThrottleRetryMs` applies. */
  readonly retryInMs?: number;
}

/**
 * Society work dispatch over the durable queue. Stateless by design: every read/write goes to the
 * queue, the society scheduler, or the process kernel, so a process restart loses nothing here.
 */
export interface SocietyDispatch {
  /**
   * Enqueue a society work item, deduplicating against queued/leased/done items: `idempotencyKey = society:{societyId}:{workItemId}`,
   * `tenantId = societyId`, priority mapped from the input (explicit, else `metadata.priority`, else
   * `normal`), `processId` = the assigned member when an assignment is already open. A duplicate
   * submit returns the live item with `deduped: true` (a read, per the queue's law).
   */
  submitWork(input: SubmitSocietyWorkInput, options?: WorkQueueTimeOptions): EnqueueWorkResult;
  /**
   * Lease the scheduler's next pick and resolve its society assignment: reuse the open episode or
   * assign through the scheduler's OWN `assign` path, then advance it to `in_progress`. Any
   * resolution failure (no active member, dead member, foreign item) FAILS the lease with the typed
   * error - the item retries and eventually dead-letters - and the error is rethrown (set `reassignUnavailable` to hand unavailable work to a live member).
   */
  dispatchNext(workerId: string, options?: WorkQueueTimeOptions): SocietyDispatchGrant | undefined;
  /**
   * Like {@link SocietyDispatch.dispatchNext}, but leases only the item submitted for `workItemId`, so a
   * consumer that runs a specific unit of work never holds (or settles) another one. `undefined` when that
   * item is not eligible right now (absent, already leased and live, or held back by `notBefore`).
   */
  dispatchItem(workerId: string, workItemId: string, options?: WorkQueueTimeOptions): SocietyDispatchGrant | undefined;
  /**
   * Settle both sides of a dispatch. TWO-PHASE, in this order, with no atomicity claimed:
   *  1. `completed`: the SOCIETY transition runs first (the scheduler's own state machine, fulfilling
   *     its commitment). If it throws, the queue lease is FAILED with the typed error (retry ->
   *     dead-letter) and the error rethrown: the society never confirmed, so no `done` is recorded.
   *  2. Only then `queue.complete(leaseId)`. If THIS throws (lease expired mid-completion), the society
   *     shows a completed episode while the queue retries - a real, VISIBLE divergence in two durable
   *     ledgers, resolved by the retry opening a fresh episode. Documented, not hidden.
   * A `failed` outcome fails only the queue side; the society episode intentionally stays OPEN (the
   * scheduler exposes no public drop): the member remains committed, a retry re-dispatches to the
   * SAME episode. A lease whose member was removed (its work handed to another member) is STALE: a `completed`
   * outcome is refused with a `stale_lease` {@link SocietyDispatchError}, never applied to the replacement's assignment, and the lease is failed for retry. A non-retryable failure ends the item `failed` (`queue.list({ state: "failed" })`); an exhausted retry budget ends it `dead` (`queue.listDead()`). `society.detectBreaches()` reports only open commitments past their `dueBy`, not queue failure states.
   */
  completeDispatch(leaseId: string, outcome: SocietyDispatchOutcome, options?: WorkQueueTimeOptions): SocietyDispatchSettlement;
  /**
   * Defer a lease without consuming a retry attempt. Used when the worker reached a durable external wait
   * (for example human approval) and the queue lease must not stay open across human time.
   */
  deferDispatch(leaseId: string, reason: string, options?: SocietyDispatchDeferOptions): SocietyDispatchSettlement;
  /** Pass-through to the queue's lease-expiry sweep. */
  expireLeases(options?: WorkQueueTimeOptions): readonly WorkQueueItem[];
  /**
   * After the queue's own expiry sweep, fail every leased society item whose lease THIS society bound (its fence names
   * an episode here) and that is stale, or whose bound member is terminal, unknown, or orphaned (composed READ-ONLY with `kernel.listOrphans`).
   * A lease it never bound (another process's, one without a fence, or one whose dispatcher died first) is left to the visibility timeout. Failing these leases increments attempts and returns items to `queued`
   * while attempts <= maxAttempts; otherwise they become `dead` (`queue.listDead()`). With `reassignUnavailable`, the next dispatch hands the episode of an unavailable member to an available one through the scheduler.
   */
  sweepOrphanedWork(options?: WorkQueueTimeOptions): SocietyDispatchSweepReport;
}

/** The open (non-terminal) assignment episode for a work item, if any - always read live. */
function openAssignmentFor(society: SocietyScheduler, workItemId: string): Assignment | undefined {
  return society.listAssignments({ workItemId, open: true })[0];
}

/** Decode a queue item back into the society work item it carries; undefined = not ours (foreign). */
function decodeSocietyWork(item: WorkQueueItem, societyId: string): SocietyWorkItemInput | undefined {
  const payload = item.payload;
  const workItemId = payload["workItemId"];
  const description = payload["description"];
  if (item.kind !== SOCIETY_WORK_KIND || payload["societyId"] !== societyId || typeof workItemId !== "string" || workItemId.length === 0 || typeof description !== "string" || description.length === 0) {
    return undefined;
  }
  const metadata = payload["metadata"];
  const metadataOk = typeof metadata === "object" && metadata !== null && !Array.isArray(metadata);
  return { id: workItemId, description, ...(metadataOk ? { metadata: metadata as JsonObject } : {}) };
}

/**
 * Work item metadata key under which an assignment episode that a dispatch lease opened records that lease's fence
 * nonce. A handoff copies the work item to the next episode, which then also carries a `previousAssignmentId`.
 */
const LEASE_NONCE_KEY = "dispatchLeaseNonce";

/** The fence a dispatch lease carries on its queue item: a nonce, plus the open episode it was picked against, if any. */
interface ItemLeaseFence {
  readonly nonce: string;
  readonly assignmentId?: string;
  readonly memberId?: string;
}

/** One-line, type-prefixed description of a caught error, used as the durable queue `lastError`. */
function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Build the queue's 3C.5 budget-pressure port from REAL process-kernel state: resolve the LIVE
 * assignee (open or prospective member for this society's items, else the pinned `processId`) and let
 * `firstBudgetBreach` on its live budget/spend decide throttling. Pressure follows the LIVE owner
 * on purpose: work handed off to a member with budget headroom un-throttles. Terminal/unknown
 * processes are NOT throttled here - liveness is the dispatch guard's and orphan sweep's law, so
 * the two failure modes (dead member vs exhausted budget) stay separately observable.
 */
export function createSocietyBudgetPressure(deps: SocietyBudgetPressureDeps): WorkPressurePort {
  const { processes, society, retryInMs } = deps;
  if (retryInMs !== undefined && (!Number.isFinite(retryInMs) || retryInMs <= 0)) {
    throw new SocietyDispatchError("invalid_work", `retryInMs must be a positive finite number, got ${String(retryInMs)}.`);
  }
  const societyId = society.getSocietyId();
  return (item: WorkQueueItem): WorkPressureSignal => {
    const decoded = decodeSocietyWork(item, societyId);
    const assignee = decoded !== undefined
      ? pressureAssignee(society, processes, decoded.id, deps.reassignUnavailable === true)
      // with the option off this is the open episode's member, else the scheduler's prospective pick
      : undefined;
    const processId = assignee ?? item.processId;
    if (processId === undefined) {
      return NOT_THROTTLED;
    }
    const record = processes.getProcess(processId);
    if (record === undefined || TERMINAL_STATUSES.includes(record.status)) {
      return NOT_THROTTLED; // liveness belongs to the sweep/dispatch guard, not to budget pressure
    }
    if (firstBudgetBreach(record.budget, record.spend) === undefined) {
      return NOT_THROTTLED;
    }
    return retryInMs !== undefined ? { throttled: true, retryInMs } : { throttled: true };
  };
}

/**
 * Create the society dispatch seam over an existing queue, society scheduler, and process kernel.
 * Durability is inherited, not duplicated: give the queue a `filePath` and the item states, leases,
 * and retry lineage survive a hard kill; this component holds no state of its own to lose.
 */
export function createSocietyDispatch(deps: SocietyDispatchDeps): SocietyDispatch {
  const { queue, society, processes } = deps;
  const nowIso = deps.nowIso ?? defaultNowIso;
  const societyId = society.getSocietyId();
  /**
   * The fence a live lease was granted with, read from the leased item: the queue holds it (and its log persists it),
   * so any dispatcher or a restarted one sees it. A lease without a nonce (granted before fencing) is not checked.
   */
  const fenceOf = (item: WorkQueueItem): ItemLeaseFence | undefined => {
    const raw = item.leaseFence;
    if (raw === undefined || typeof raw.nonce !== "string" || raw.nonce.length === 0) {
      return undefined;
    }
    return {
      nonce: raw.nonce,
      ...(typeof raw.assignmentId === "string" ? { assignmentId: raw.assignmentId } : {}),
      ...(typeof raw.memberId === "string" ? { memberId: raw.memberId } : {})
    };
  };

  /**
   * The assignment episode THIS society bound a lease to, if it did: the open episode the lease was picked against,
   * or else the episode the lease opened (it carries the lease's nonce and is no handoff's successor). Undefined
   * when this society never bound the lease: its society write has not happened yet, the leasing process died before
   * it, or another process with its own society holds the lease.
   */
  const boundEpisode = (fence: ItemLeaseFence, workItemId: string): Assignment | undefined => {
    const episodes = society.listAssignments({ workItemId });
    return withRecoverySuccessor(episodes, fence.nonce, fence.assignmentId !== undefined
      ? episodes.find((episode) => episode.id === fence.assignmentId)
      : episodes.find((episode) => episode.previousAssignmentId === undefined && episode.workItem.metadata?.[LEASE_NONCE_KEY] === fence.nonce));
  };

  /**
   * Why `leaseId` is stale, or undefined. Stale only on positive evidence: this society bound the lease to an episode
   * and the work item's open episode is now a different one (its member was removed and the work handed on). A lease
   * this society never bound is not stale here: the visibility timeout owns it. With no open
   * assignment the scheduler's own refusal stands.
   */
  const staleReason = (leaseId: string, item: WorkQueueItem, workItemId: string): string | undefined => {
    const fence = fenceOf(item);
    const open = openAssignmentFor(society, workItemId);
    if (fence === undefined || open === undefined) {
      return undefined;
    }
    const bound = boundEpisode(fence, workItemId);
    if (bound === undefined || bound.id === open.id) {
      return undefined;
    }
    return `stale_lease: lease ${leaseId} was granted for assignment ${bound.id} of member ${bound.memberId}, but ${workItemId} is now assigned to ${open.memberId} (assignment ${open.id}); the old lease is revoked`;
  };

  /** Revoke a stale lease: fail it for retry (the refusal is recorded as the item's lastError; the settle clears the token). */
  const revokeStale = (leaseId: string, reason: string, workItemId: string, options?: WorkQueueTimeOptions): SocietyDispatchError => {
    failLeaseForRetry(leaseId, reason, options);
    return new SocietyDispatchError("stale_lease", `${reason}.`, { leaseId, workItemId });
  };

  /** Require a non-blank text field at the submission boundary (fail-closed before any enqueue). */
  const requireText = (value: string | undefined, field: string): string => {
    const text = value?.trim() ?? "";
    if (text.length === 0) {
      throw new SocietyDispatchError("invalid_work", `submitWork: ${field} must be a non-empty string.`, { field });
    }
    return text;
  };

  /** Map the declared priority: explicit input wins, then `metadata.priority`, else `normal`. */
  const resolvePriority = (explicit: WorkQueueItemPriority | undefined, metadata: JsonObject | undefined): WorkQueueItemPriority => {
    const declared = explicit ?? metadata?.["priority"] ?? "normal";
    if (typeof declared !== "string" || !PRIORITIES.includes(declared as WorkQueueItemPriority)) {
      throw new SocietyDispatchError("invalid_work", `submitWork: declared priority must be one of ${PRIORITIES.join(", ")}, got ${String(declared)}.`, { declared: String(declared) });
    }
    return declared as WorkQueueItemPriority;
  };

  /**
   * Fail a lease so the item retries/dead-letters. Queue lease errors are swallowed on purpose:
   * an expired/superseded lease means the queue's own sweep already owns recovery, and the
   * ORIGINAL error still surfaces to the caller - nothing is lost either way.
   */
  const failLeaseForRetry = (leaseId: string, message: string, options?: WorkQueueTimeOptions): void => {
    try {
      queue.fail(leaseId, maskedEventErrorText(message), { retryable: true, ...(options?.now !== undefined ? { now: options.now } : {}) });
    } catch { /* the expiry sweep owns the requeue */ }
  };

  /** Why `processId` cannot receive work right now, or undefined when it is live. */
  const processUnavailable = (processId: string): string | undefined => {
    const record = processes.getProcess(processId);
    if (record === undefined) {
      return "unknown to the process kernel";
    }
    if (TERMINAL_STATUSES.includes(record.status)) {
      return `terminal (${record.status})`;
    }
    return record.orphanedSince !== undefined ? `orphaned since ${record.orphanedSince}` : undefined;
  };

  /** Lease the next eligible item (only the one with `idempotencyKey` when given) and resolve its assignment. */
  const leaseAndResolve = (workerId: string, idempotencyKey: string | undefined, options?: WorkQueueTimeOptions): SocietyDispatchGrant | undefined => {
    const lease = queue.lease(workerId, {
      kind: SOCIETY_WORK_KIND,
      tenantId: societyId,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(options?.now !== undefined ? { now: options.now } : {}),
      // The fence rides the `leased` event itself. The hook only mints a nonce and READS the open episode: it writes
      // nothing, because on a shared event store a lost append re-runs the lease (and the hook) and a write here
      // would outlive a lease another process won. The society write happens below, once the lease is recorded.
      fenceFor: (item: WorkQueueItem): JsonObject | undefined => {
        const decodedPick = decodeSocietyWork(item, societyId);
        if (decodedPick === undefined) {
          return undefined; // not ours: the foreign-item path below fails the lease
        }
        const open = openAssignmentFor(society, decodedPick.id);
        return { nonce: randomUUID(), ...(open !== undefined ? { assignmentId: open.id, memberId: open.memberId } : {}) };
      }
    });
    if (lease === undefined) {
      return undefined;
    }
    const decoded = decodeSocietyWork(lease.item, societyId);
    if (decoded === undefined) {
      // Not this society's work: back it off through the retry machinery (never silently dropped,
      // a mis-routed item dead-letters after maxAttempts, inspectable) and fail loudly.
      const error = new SocietyDispatchError("foreign_item", `dispatchNext: leased item ${lease.item.id} (kind ${lease.item.kind}) is not society ${societyId} work; failing the lease for retry/dead-letter.`, { itemId: lease.item.id, kind: lease.item.kind });
      failLeaseForRetry(lease.leaseId, error.message, options);
      throw error;
    }
    try {
      const fence = fenceOf(lease.item);
      if (fence === undefined) {
        throw new SocietyDispatchError("lease_not_found", `dispatchNext: lease ${lease.leaseId} on ${decoded.id} was granted without its fence; failing the lease for retry.`, { leaseId: lease.leaseId, workItemId: decoded.id });
      }
      // Bind the recorded lease to its episode. The open episode must still be the one the lease was picked against;
      // if another writer changed it in between, this lease is ours alone and is failed for retry.
      const open = openAssignmentFor(society, decoded.id);
      if (open?.id !== fence.assignmentId) {
        throw new SocietyDispatchError("stale_lease", `dispatchNext: the open assignment of ${decoded.id} changed between the pick and the lease (${fence.assignmentId ?? "none"} -> ${open?.id ?? "none"}); failing lease ${lease.leaseId} for retry.`, { leaseId: lease.leaseId, workItemId: decoded.id });
      }
      // Reuse the open episode or assign through the scheduler's OWN path - never a parallel table. A new episode
      // records the lease's nonce in its work item metadata, so any dispatcher on this society can tell which lease
      // opened it. The queue paces the plane, so a lease is never failed because every member is at capacity:
      // the assignment over-subscribes the least-loaded member instead of dead-lettering the work.
      let assignment = withAvailableMember(deps.reassignUnavailable === true, society, processes, open ?? society.assign({ ...decoded, metadata: { ...(decoded.metadata ?? {}), [LEASE_NONCE_KEY]: fence.nonce } }, { withinCapacity: false }), fence.nonce);
      const unavailable = processUnavailable(assignment.memberId);
      if (unavailable !== undefined) {
        throw new SocietyDispatchError("member_unavailable", `dispatchNext: assigned member ${assignment.memberId} for ${decoded.id} is ${unavailable}; refusing to dispatch to a dead member.`, { workItemId: decoded.id, memberId: assignment.memberId, reason: unavailable });
      }
      if (assignment.status === "assigned" || assignment.status === "accepted") {
        assignment = society.startAssignment(decoded.id); // the lease grant IS the start of execution
      }
      return { lease, assignment, fence: { nonce: fence.nonce, memberId: assignment.memberId, assignmentId: assignment.id }, dispatchedAt: nowIso() };
    } catch (error) {
      // The lease must not be lost to a resolution failure: fail it (retry -> dead-letter), rethrow.
      failLeaseForRetry(lease.leaseId, describeError(error), options);
      throw error;
    }
  };

  return {
    submitWork(input: SubmitSocietyWorkInput, options?: WorkQueueTimeOptions): EnqueueWorkResult {
      const id = requireText(input.workItem?.id, "workItem.id");
      const description = requireText(input.workItem?.description, "workItem.description");
      const metadata = input.workItem.metadata;
      const priority = resolvePriority(input.priority, metadata);
      const assigned = openAssignmentFor(society, id);
      return queue.enqueue(
        {
          idempotencyKey: societyWorkIdempotencyKey(societyId, id),
          kind: SOCIETY_WORK_KIND,
          payload: { societyId, workItemId: id, description, ...(metadata !== undefined ? { metadata } : {}) },
          priority,
          tenantId: societyId,
          ...(assigned !== undefined ? { processId: assigned.memberId } : {}),
          ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
          ...(input.notBefore !== undefined ? { notBefore: input.notBefore } : {})
        },
        options
      );
    },

    dispatchNext(workerId: string, options?: WorkQueueTimeOptions): SocietyDispatchGrant | undefined {
      return leaseAndResolve(workerId, undefined, options);
    },

    dispatchItem(workerId: string, workItemId: string, options?: WorkQueueTimeOptions): SocietyDispatchGrant | undefined {
      return leaseAndResolve(workerId, societyWorkIdempotencyKey(societyId, requireText(workItemId, "workItemId")), options);
    },

    completeDispatch(leaseId: string, outcome: SocietyDispatchOutcome, options?: WorkQueueTimeOptions): SocietyDispatchSettlement {
      const leasedItem = queue.list({ state: "leased" }).find((candidate) => candidate.leaseId === leaseId);
      if (leasedItem === undefined) {
        // Delegate to the queue so the caller gets its PRECISE typed lease error (unknown vs stale).
        if (outcome.result === "completed") {
          queue.complete(leaseId, options);
        } else {
          queue.fail(leaseId, maskedEventErrorText(outcome.error), options ?? {});
        }
        throw new SocietyDispatchError("lease_not_found", `completeDispatch: lease ${leaseId} settled without a leased item; queue state is inconsistent.`, { leaseId });
      }
      const decoded = decodeSocietyWork(leasedItem, societyId);
      if (decoded === undefined) {
        // Fail-closed WITHOUT settling: this dispatcher does not own the item, so it must not
        // consume its retry budget; the visibility timeout returns it to its rightful consumer.
        throw new SocietyDispatchError("foreign_item", `completeDispatch: lease ${leaseId} holds item ${leasedItem.id} which is not society ${societyId} work; refusing to settle it.`, { leaseId, itemId: leasedItem.id });
      }
      const stale = outcome.result === "completed" ? staleReason(leaseId, leasedItem, decoded.id) : undefined;
      if (stale !== undefined) {
        throw revokeStale(leaseId, stale, decoded.id, options);
      }
      if (outcome.result === "failed") {
        // Queue side only; the society episode stays open on purpose (see the interface JSDoc).
        const failed = queue.fail(leaseId, maskedEventErrorText(outcome.error), {
          ...(outcome.retryable !== undefined ? { retryable: outcome.retryable } : {}),
          ...(outcome.retryInMs !== undefined ? { retryInMs: outcome.retryInMs } : {}),
          ...(options?.now !== undefined ? { now: options.now } : {})
        });
        const open = openAssignmentFor(society, decoded.id);
        return { item: failed, ...(open !== undefined ? { assignment: open } : {}), settledAt: nowIso() };
      }
      // TWO-PHASE COMPLETION - society first, queue second (ordering rationale in the interface JSDoc).
      let assignment: Assignment;
      try {
        const open = openAssignmentFor(society, decoded.id);
        if (open !== undefined && (open.status === "assigned" || open.status === "accepted")) {
          society.startAssignment(decoded.id); // walk only LEGAL edges of the scheduler's state machine
        }
        assignment = society.completeAssignment(decoded.id, outcome.evidenceRefs !== undefined ? { evidenceRefs: outcome.evidenceRefs } : {});
      } catch (error) {
        failLeaseForRetry(leaseId, describeError(error), options);
        throw error;
      }
      const item = queue.complete(leaseId, {
        ...(options?.now !== undefined ? { now: options.now } : {}),
        ...(outcome.output !== undefined ? { result: outcome.output } : {})
      });
      return { item, assignment, settledAt: nowIso() };
    },

    deferDispatch(leaseId: string, reason: string, options?: SocietyDispatchDeferOptions): SocietyDispatchSettlement {
      const leasedItem = queue.list({ state: "leased" }).find((candidate) => candidate.leaseId === leaseId);
      if (leasedItem === undefined) {
        queue.defer(leaseId, reason, options ?? {});
        throw new SocietyDispatchError("lease_not_found", `deferDispatch: lease ${leaseId} deferred without a leased item; queue state is inconsistent.`, { leaseId });
      }
      const decoded = decodeSocietyWork(leasedItem, societyId);
      if (decoded === undefined) {
        throw new SocietyDispatchError("foreign_item", `deferDispatch: lease ${leaseId} holds item ${leasedItem.id} which is not society ${societyId} work; refusing to settle it.`, { leaseId, itemId: leasedItem.id });
      }
      const stale = staleReason(leaseId, leasedItem, decoded.id);
      if (stale !== undefined) {
        throw revokeStale(leaseId, stale, decoded.id, options);
      }
      const item = queue.defer(leaseId, reason, {
        ...(options?.retryInMs !== undefined ? { retryInMs: options.retryInMs } : {}),
        ...(options?.now !== undefined ? { now: options.now } : {})
      });
      const open = openAssignmentFor(society, decoded.id);
      return { item, ...(open !== undefined ? { assignment: open } : {}), settledAt: nowIso() };
    },

    expireLeases(options?: WorkQueueTimeOptions): readonly WorkQueueItem[] {
      return queue.expireLeases(options);
    },

    sweepOrphanedWork(options?: WorkQueueTimeOptions): SocietyDispatchSweepReport {
      const expired = queue.expireLeases(options);
      // Compose READ-ONLY with the kernel's orphan detection (3C.6): a process whose parent died is not a safe assignee.
      const orphanIds = new Set(processes.listOrphans().map((record) => record.ref.id));
      const failed: WorkQueueItem[] = [];
      for (const item of queue.list({ state: "leased", kind: SOCIETY_WORK_KIND })) {
        const decoded = decodeSocietyWork(item, societyId);
        if (decoded === undefined || item.leaseId === undefined) {
          continue;
        }
        // Only a lease this society bound is its to revoke. Another process's lease, a lease without a fence, or one
        // whose dispatcher died before binding it is left to the visibility timeout, even if it names a member this
        // process's kernel reports dead or does not know.
        const fence = fenceOf(item);
        const bound = fence !== undefined ? boundEpisode(fence, decoded.id) : undefined;
        if (bound === undefined) {
          continue;
        }
        const staleLease = staleReason(item.leaseId, item, decoded.id);
        if (staleLease !== undefined) {
          failed.push(queue.fail(item.leaseId, staleLease, { retryable: true, ...(options?.now !== undefined ? { now: options.now } : {}) }));
          continue;
        }
        const processId = bound.memberId;
        const reason = orphanIds.has(processId) ? "orphaned (parent process terminal or unknown)" : processUnavailable(processId);
        if (reason === undefined) {
          continue;
        }
        failed.push(
          queue.fail(item.leaseId, `society dispatch sweep: assigned process ${processId} is ${reason}; failing the lease so the work re-dispatches instead of leaking.`, {
            retryable: true,
            ...(options?.now !== undefined ? { now: options.now } : {})
          })
        );
      }
      return { expired, failed, sweptAt: nowIso() };
    }
  };
}

// --- unavailable-member reassignment (opt-in) --------------------------------------------------------

/** Opt-in unavailable-member reassignment, merged into `SocietyDispatchDeps` declared above. */
export interface SocietyDispatchDeps {
  /**
   * Hand the open episode of an unavailable member (unknown to the process kernel, terminal, flagged orphaned, or
   * listed by `kernel.listOrphans`) to an available member through the scheduler's `reassignUnavailable` when a
   * lease resolves, instead of failing the lease with `member_unavailable`. With no available member the lease
   * fails with `member_unavailable`. Default `false`.
   */
  readonly reassignUnavailable?: boolean;
}

/** Opt-in unavailable-member preview, merged into `SocietyBudgetPressureDeps` declared above. */
export interface SocietyBudgetPressureDeps {
  /**
   * Check the budget of the member a dispatch with `reassignUnavailable` runs on: when the open or prospective member
   * is unavailable, the available successor that recovery would choose. Match the dispatch's setting. Default `false`.
   */
  readonly reassignUnavailable?: boolean;
}

/** Work item metadata key on a recovery successor: the nonce of the lease whose resolution opened it. */
const LEASE_RECOVERY_NONCE_KEY = "dispatchRecoveryNonce";

/** One liveness rule for recovery and its budget preview. The kernel's orphan list is read once per call. */
function memberLiveness(processes: AgentProcessKernel): (processId: string) => string | undefined {
  const computedOrphans = new Set(processes.listOrphans().map((record) => record.ref.id));
  return (processId) => {
    const record = processes.getProcess(processId);
    if (record === undefined) return "unknown to the process kernel";
    if (TERMINAL_STATUSES.includes(record.status)) return `terminal (${record.status})`;
    if (record.orphanedSince !== undefined) return `orphaned since ${record.orphanedSince}`;
    return computedOrphans.has(processId) ? "orphaned (parent process terminal or unknown)" : undefined;
  };
}

/**
 * The episode a lease is bound to, or the recovery successor that the same lease opened from it: exactly one hop,
 * proven by this lease's nonce under the recovery key. A later handoff of that successor (descale, rebalance) is not
 * matched, so such a handoff still makes the lease stale.
 */
function withRecoverySuccessor(episodes: readonly Assignment[], nonce: string, base: Assignment | undefined): Assignment | undefined {
  if (base === undefined) return undefined;
  return episodes.find((episode) => episode.previousAssignmentId === base.id && episode.workItem.metadata?.[LEASE_RECOVERY_NONCE_KEY] === nonce) ?? base;
}

/** Read-only preview of the member the next dispatch of `workItemId` runs on (see `reassignUnavailable`). */
function pressureAssignee(society: SocietyScheduler, processes: AgentProcessKernel, workItemId: string, reassign: boolean): string | undefined {
  const existing = openAssignmentFor(society, workItemId)?.memberId;
  if (existing !== undefined && !reassign) return existing;
  const openLoads = new Map<string, number>();
  for (const assignment of society.listAssignments({ open: true })) {
    openLoads.set(assignment.memberId, (openLoads.get(assignment.memberId) ?? 0) + 1);
  }
  const loadOf = (memberId: string): number => openLoads.get(memberId) ?? 0;
  const members = society.listMembers();
  const current = existing ?? pickAssigneeMember(members, loadOf)?.process.id;
  if (!reassign || current === undefined) return current;
  const unavailable = memberLiveness(processes);
  if (unavailable(current) === undefined) return current;
  return pickAssigneeMember(members.filter((member) => unavailable(member.process.id) === undefined), loadOf, current)?.process.id ?? current;
}

/** With the option on, hand an unavailable member's episode to an available member; the scheduler selects and records it. */
function withAvailableMember(enabled: boolean, society: SocietyScheduler, processes: AgentProcessKernel, assignment: Assignment, nonce: string): Assignment {
  if (!enabled) return assignment;
  const unavailable = memberLiveness(processes);
  const reason = unavailable(assignment.memberId);
  if (reason === undefined) return assignment;
  const unavailableMemberIds = society.listMembers().map((member) => member.process.id).filter((id) => unavailable(id) !== undefined);
  try {
    return society.reassignUnavailable(assignment.workItem.id, {
      reason: `member_unavailable: ${reason}`,
      unavailableMemberIds,
      withinCapacity: false,
      successorMetadata: { [LEASE_RECOVERY_NONCE_KEY]: nonce }
    });
  } catch (error) {
    if (!(error instanceof SocietySchedulerError) || error.code !== "NO_ACTIVE_MEMBER") throw error;
    throw new SocietyDispatchError("member_unavailable", `dispatchNext: assigned member ${assignment.memberId} for ${assignment.workItem.id} is ${reason}; refusing to dispatch to a dead member.`, { workItemId: assignment.workItem.id, memberId: assignment.memberId, reason });
  }
}

// Appended last (imports are hoisted) so the cited line numbers above stay where they are.
import { SocietySchedulerError } from "../society/errors.js";
