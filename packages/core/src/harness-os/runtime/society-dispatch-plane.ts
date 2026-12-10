/**
 * Society dispatch PLANE assembly - the reusable "stand up a durable society-work dispatch plane"
 * primitive (Phase 5E).
 *
 * WHY: {@link createSocietyDispatch} composes three kernels (work queue + society scheduler + process
 * kernel), but every production caller then has to hand-wire the roster and register each member as a
 * live process before `submitWork`/`dispatchNext` can flow real work. This module folds that assembly
 * into one call so a society run (or any managed-society path) can PRODUCE real work onto the durable
 * plane, LEASE it, and SETTLE it without re-deriving the plumbing:
 *  - kernel: each member is spawned AND started, so it is a live (non-terminal) assignee.
 *  - scheduler: each member is spawned AND admitted, so `assign` resolves to a real active member.
 *  - queue: file-backed when `queueFilePath` is set (durable, crash-recoverable) or in-memory otherwise;
 *    the society budget-pressure port (3C.5) is wired by default so an over-budget assignee throttles.
 *  - dispatch: the audited {@link SocietyDispatch} seam over exactly those three kernels.
 *
 * Membership is IDEMPOTENT: calling {@link SocietyDispatchPlane.ensureMember} twice (or booting from a
 * rehydrated kernel/scheduler where the member already exists) is a no-op, so a restarted plane never
 * double-spawns.
 *
 * @module harness-os/runtime/society-dispatch-plane
 */

import { nowIso as defaultNowIso } from "../../id.js";
import type { JsonObject } from "../../types.js";
import { createAgentProcessKernel, type AgentProcessBudget, type AgentProcessKernel } from "../process/index.js";
import { TERMINAL_STATUSES } from "../process/lifecycle.js";
import {
  createSocietyScheduler,
  type SocietyEvent,
  type SocietyScheduler
} from "../society/index.js";
import { createWorkQueue, type WorkQueue } from "../process-queue/index.js";
import { createSocietyBudgetPressure, createSocietyDispatch, type SocietyDispatch } from "./society-dispatch.js";

/** One member to seat on the plane: a stable id, an optional role, and an optional process budget. */
export interface SocietyDispatchPlaneMemberInput {
  readonly id: string;
  readonly role?: string;
  readonly budget?: AgentProcessBudget;
}

/** Construction options for {@link createSocietyDispatchPlane}. All kernels are optional-injectable. */
export interface SocietyDispatchPlaneInput {
  readonly societyId: string;
  /** Members to seat immediately (each spawned+started in the kernel and spawned+admitted in the roster). */
  readonly members?: readonly SocietyDispatchPlaneMemberInput[];
  /** File path for the durable JSONL work-queue log. When omitted the queue is in-memory (non-durable). */
  readonly queueFilePath?: string;
  /** ISO clock for dispatch receipts + scheduler ledger. Defaults to the shared `nowIso`. */
  readonly nowIso?: () => string;
  /** Epoch-ms clock for the queue + process kernel. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Inject a shared/rehydrated process kernel. A fresh one is created when omitted. */
  readonly kernel?: AgentProcessKernel;
  /** Inject a shared/rehydrated society scheduler. A fresh one is created when omitted. */
  readonly scheduler?: SocietyScheduler;
  /** Wire the 3C.5 budget-pressure port onto the queue (default true). */
  readonly budgetPressure?: boolean;
  /** Lease visibility timeout (ms) forwarded to the queue. */
  readonly leaseVisibilityMs?: number;
}

/** A recorded agent-to-agent message projected onto the durable society ledger. */
export interface SocietyDispatchPlaneMessageInput {
  readonly from: string;
  readonly to?: readonly string[];
  readonly summary: string;
  readonly payload?: JsonObject;
  readonly causedByEventId?: string;
}

/** The assembled plane: the three kernels, the dispatch seam, and idempotent membership + message ports. */
export interface SocietyDispatchPlane {
  readonly societyId: string;
  readonly dispatch: SocietyDispatch;
  readonly scheduler: SocietyScheduler;
  readonly processes: AgentProcessKernel;
  readonly queue: WorkQueue;
  /** Seat `memberId` as a live process + active roster member. Idempotent (safe to call repeatedly). */
  ensureMember(memberId: string, role?: string, budget?: AgentProcessBudget): void;
  /** Record one agent-to-agent message on the durable society ledger (a `message` event). */
  recordMessage(input: SocietyDispatchPlaneMessageInput): SocietyEvent;
}

/**
 * Assemble a ready-to-use durable society dispatch plane. After this returns, `dispatch.submitWork`
 * has real active members to assign to and the queue can be leased/drained end-to-end.
 */
export function createSocietyDispatchPlane(input: SocietyDispatchPlaneInput): SocietyDispatchPlane {
  const societyId = input.societyId.trim();
  if (societyId.length === 0) {
    throw new Error("createSocietyDispatchPlane: societyId must be a non-empty string.");
  }
  const nowIso = input.nowIso ?? defaultNowIso;
  const now = input.now ?? Date.now;
  const processes = input.kernel ?? createAgentProcessKernel({ now });
  const scheduler = input.scheduler ?? createSocietyScheduler({ societyId, nowIso });

  const queue = createWorkQueue({
    now,
    ...(input.queueFilePath !== undefined ? { filePath: input.queueFilePath } : {}),
    ...(input.leaseVisibilityMs !== undefined ? { leaseVisibilityMs: input.leaseVisibilityMs } : {}),
    ...(input.budgetPressure !== false
      ? { pressureOf: createSocietyBudgetPressure({ processes, society: scheduler }) }
      : {})
  });

  const dispatch = createSocietyDispatch({ queue, society: scheduler, processes, nowIso });

  const memberRef = (id: string) => ({ id, kind: "agent" as const, societyId });
  const seatedMembers = new Map<string, "starting" | "active" | "paused">();
  for (const m of scheduler.listMembers()) {
    seatedMembers.set(m.process.id, m.status);
  }

  const ensureMember = (memberId: string, role?: string, budget?: AgentProcessBudget): void => {
    const id = memberId.trim();
    if (id.length === 0) {
      throw new Error("createSocietyDispatchPlane: member id must be a non-empty string.");
    }
    // Kernel: spawn a fresh process, or revive a re-seatable one; a terminal record cannot take work.
    const existingProcess = processes.getProcess(id);
    if (existingProcess === undefined) {
      processes.spawn({
        id,
        kind: "agent",
        identity: { role: role ?? "worker" },
        societyId,
        ...(budget !== undefined ? { budget } : {})
      });
      processes.start(id);
    } else if (TERMINAL_STATUSES.includes(existingProcess.status)) {
      throw new Error(`createSocietyDispatchPlane: member ${id} is terminal (${existingProcess.status}) and cannot be seated.`);
    }
    // Scheduler roster: spawn + admit so `assign` sees an active member. Idempotent by roster membership.
    let status = seatedMembers.get(id);
    if (status === undefined) {
      try {
        scheduler.spawn({ process: memberRef(id), ...(role !== undefined ? { role } : {}) });
        scheduler.admit(id);
        seatedMembers.set(id, "active");
      } catch (error) {
        // Reconcile if another caller mutated the shared scheduler directly outside ensureMember.
        const current = scheduler.listMembers().find((m) => m.process.id === id);
        if (current === undefined) throw error;
        status = current.status;
        seatedMembers.set(id, status);
        if (status === "starting") {
          scheduler.admit(id);
          seatedMembers.set(id, "active");
        }
      }
    } else if (status === "starting") {
      scheduler.admit(id);
      seatedMembers.set(id, "active");
    }
  };

  for (const member of input.members ?? []) {
    ensureMember(member.id, member.role, member.budget);
  }

  return {
    societyId,
    dispatch,
    scheduler,
    processes,
    queue,
    ensureMember,
    recordMessage(message: SocietyDispatchPlaneMessageInput): SocietyEvent {
      return scheduler.recordMessage({
        sender: memberRef(message.from),
        ...(message.to !== undefined ? { recipients: message.to.map(memberRef) } : {}),
        summary: message.summary,
        ...(message.payload !== undefined ? { payload: message.payload } : {}),
        ...(message.causedByEventId !== undefined ? { causedByEventId: message.causedByEventId } : {})
      });
    }
  };
}
