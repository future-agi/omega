// Omega Agent Harness OS - the preemption controller (P-4 act).
//
// `selectPreemption` (process-queue/scheduler.ts) is the pure LAW: given the running slots and the queue,
// which slot should a starving higher-band item reclaim? This controller is the ACT. One `tick()` asks the
// law and, on a decision, does two synchronous steps with nothing in between:
//  1. `preemptProcess` moves the victim's process `running -> paused` with the `{ preempted: true }`
//     marker (resumable; durable when the kernel is). A harness that runs the process through
//     `defineAgentProcess` hears that transition as a stop: `ctx.signal` aborts with `preempted`,
//     the sandbox provider ends the command in flight, and `start()` resolves.
//  2. `queue.defer` returns the victim's leased work item to `queued` WITHOUT spending a retry, so the
//     work runs again when it is next leased (the challenger, which now outranks it, is leased first).
// Both preconditions (the process is `running`; the item still holds that lease) are checked before
// either step, so a stale slot snapshot changes nothing.

import {
  AgentProcessNotFoundError,
  AgentProcessTransitionError,
  type AgentProcessKernel,
  type AgentProcessRecord
} from "../../harness-os-process-kernel.js";
import {
  selectPreemption,
  WorkQueueError,
  type PreemptibleRunningSlot,
  type PreemptionDecision,
  type PreemptionThresholds,
  type WorkQueue,
  type WorkQueueItem
} from "../../harness-os-process-queue.js";
import { preemptProcess } from "./durable-process-kernel.js";
import { ownField } from "../../own-fields.js";

/** Options for {@link createPreemptionController}. */
export interface PreemptionControllerOptions {
  /** The process table that owns the running slots; the victim is preempted through it. */
  readonly processes: AgentProcessKernel;
  /** The queue holding the starving challengers and the victim's lease. */
  readonly queue: WorkQueue;
  /** The preemption law's thresholds. `starvationMs` is required; see `selectPreemption`. */
  readonly thresholds: PreemptionThresholds;
  /**
   * The running slots to consider. Default: every `leased` queue item that names a `processId` whose
   * process is `running`, with the item's priority, lease and tenant, and the process's `startedAt`.
   */
  readonly runningSlots?: () => readonly PreemptibleRunningSlot[];
  /**
   * The pool's slot count. When fewer slots are running, `tick()` preempts nothing: the challenger can take
   * the free slot. Default: no check (call `tick()` only when the pool is full).
   */
  readonly capacity?: number;
  /** Epoch-ms clock for the law and the queue. Default `Date.now`. */
  readonly now?: () => number;
  /** Backoff for the deferred victim item: it is not leasable before `now + retryInMs`. Default none. */
  readonly retryInMs?: number;
}

/** What one preemption did. */
export interface PreemptionOutcome {
  /** The law's decision. */
  readonly decision: PreemptionDecision;
  /** The victim's process record after the preemption (`paused`, marked `{ preempted: true }`). */
  readonly process: AgentProcessRecord;
  /** The victim's work item after the deferral (`queued`); absent when the slot named no lease. */
  readonly deferred?: WorkQueueItem;
}

/** Applies the preemption law to a process table and a work queue. */
export interface PreemptionController {
  /**
   * Apply the law once. Returns what was done, or `null` when nothing should be preempted now.
   *
   * @throws `AgentProcessTransitionError` (`illegal_transition`) when the victim's process is not
   *   `running`, `AgentProcessNotFoundError` when it is unknown, or `WorkQueueError` `stale_lease` when its
   *   item no longer holds the slot's lease (or the lease expired); nothing is changed then.
   */
  tick(): PreemptionOutcome | null;
}

/**
 * Create a preemption controller: the act that pairs `selectPreemption` with a resumable preemption of the
 * victim's process and a deferral of its work item. See {@link PreemptionController.tick}.
 *
 * @param options - The process table, the queue, the thresholds and optional slot source, capacity and clock.
 * @returns A controller; nothing runs until `tick()` is called (on your own schedule, for example each
 *   time a worker looks for work while the pool is full).
 */
export function createPreemptionController(options: PreemptionControllerOptions): PreemptionController {
  const now = options.now ?? Date.now;
  const runningSlots = options.runningSlots ?? (() => leasedRunningSlots(options.processes, options.queue));
  return {
    tick() {
      const at = now();
      const running = runningSlots();
      if (options.capacity !== undefined && running.length < options.capacity) return null;
      const decision = selectPreemption(running, options.queue.list({ state: "queued" }), at, options.thresholds);
      if (decision === null) return null;
      const victim = options.processes.getProcess(decision.preemptProcessId);
      if (victim === undefined) throw new AgentProcessNotFoundError(decision.preemptProcessId);
      if (victim.status !== "running") {
        throw new AgentProcessTransitionError(victim.ref.id, "pause", victim.status, ["running"]);
      }
      const leaseId = decision.preemptLeaseId;
      if (leaseId !== undefined) {
        const item = options.queue.get(decision.preemptWorkItemId);
        if (item?.state !== "leased" || item.leaseId !== leaseId || (item.leaseExpiresAt !== undefined && at > item.leaseExpiresAt)) {
          throw new WorkQueueError("stale_lease", `Cannot preempt: lease ${leaseId} no longer holds item ${decision.preemptWorkItemId}.`, {
            leaseId,
            workItemId: decision.preemptWorkItemId
          });
        }
      }
      const reason = `preempted for ${decision.forItem.priority} item ${decision.forItem.id} after ${decision.waitedMs} ms`;
      const paused = preemptProcess(options.processes, decision.preemptProcessId, reason);
      const deferred =
        leaseId !== undefined
          ? options.queue.defer(leaseId, reason, {
              now: at,
              ...(options.retryInMs !== undefined ? { retryInMs: options.retryInMs } : {})
            })
          : undefined;
      return { decision, process: paused, ...(deferred !== undefined ? { deferred } : {}) };
    }
  };
}

/** The default slot source: leased items whose named process is running. */
function leasedRunningSlots(processes: AgentProcessKernel, queue: WorkQueue): readonly PreemptibleRunningSlot[] {
  const slots: PreemptibleRunningSlot[] = [];
  for (const item of queue.list({ state: "leased" })) {
    const processId = ownField(item, "processId"), tenantId = ownField(item, "tenantId"); // the item's own ids (P-POLL B2): an inherited one names no process or tenant
    if (processId === undefined) continue;
    const record = processes.getProcess(processId);
    if (record?.status !== "running") continue;
    slots.push({
      processId,
      workItemId: item.id,
      ...(item.leaseId !== undefined ? { leaseId: item.leaseId } : {}),
      priority: item.priority,
      startedAt: record.startedAt !== undefined ? Date.parse(record.startedAt) : item.enqueueAt,
      ...(tenantId !== undefined ? { tenantId } : {})
    });
  }
  return slots;
}
