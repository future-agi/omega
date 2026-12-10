import {
  createAgentInteractionEvent,
  type AgentSociety,
  type InteractionTrace,
} from "./agent-communication.js";
import { createAgentOrchestrationPlan, createAgentOrchestrationReceipt } from "./agent-orchestration.js";
import { createAgentSocietySessionReceiptsFromTrace } from "./agent-society-session.js";
import { createSocietyDeadlineError } from "./society-deadline-error.js";
import type { SocietyFormationRecord } from "./society-goal-roles.js";
import type { SocietyRunResult } from "./society-runtime.js";
import { societyWallClockDefaultDiagnostic } from "./society-termination-defaults.js";

/** Facts available before dispatch; unset fields denote stages that have not finished. */
export interface SocietyPlanningSnapshot {
  societyId?: string;
  formation?: SocietyFormationRecord;
  society?: AgentSociety;
}

/**
 * Bound setup by the run's original wall-clock allowance, not a fresh allowance per model call.
 * Dispatch already enforces the remaining run time, including its plan-sized default, so it stops
 * this timer once planning finishes. No extra reads of the caller's injected clock are needed.
 */
export function createSocietyPlanningDeadline(input: {
  readonly startedAtMs: number;
  readonly maxWallClockMs: number;
  readonly signal?: AbortSignal;
}) {
  const controller = new AbortController();
  const reason = createSocietyDeadlineError(input.maxWallClockMs);
  reason.name = "AbortError";
  const signal = input.signal === undefined
    ? controller.signal
    : AbortSignal.any([input.signal, controller.signal]);
  const deadlineAtMs = input.startedAtMs + input.maxWallClockMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const arm = (): void => {
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) {
      controller.abort(reason);
      return;
    }
    // Node clamps an oversized timeout to 1 ms. Re-arm long budgets instead.
    timer = setTimeout(arm, Math.min(remainingMs, 2_147_483_647));
  };
  // Preserve the existing unbounded behavior for non-finite limits rather than overflowing a timer.
  if (Number.isFinite(input.maxWallClockMs)) arm();
  return {
    signal,
    finish,
    isTimeout: (error: unknown): boolean => error === reason && signal.reason === reason,
  };
}

/** A planning timeout records no dispatch, contribution, or successful acceptance. */
export function societyPlanningTimeoutResult(input: {
  readonly protocol: SocietyRunResult["protocol"];
  readonly societyId: string;
  readonly goal: string;
  readonly snapshot: SocietyPlanningSnapshot;
  readonly maxWallClockMs: number;
  readonly wallClockIsDefault: boolean;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly idGen: () => string;
}): SocietyRunResult {
  const { societyId, goal, snapshot, endedAt } = input;
  const terminatedBy = `maxWallClockMs:${input.maxWallClockMs}`;
  const trace: InteractionTrace = {
    id: input.idGen(),
    conversationId: societyId,
    endpoints: (snapshot.society?.members ?? []).map((member) => ({
      id: member.endpoint.id, kind: "agent", agentId: member.endpoint.id, name: member.role,
    })),
    events: snapshot.society === undefined ? [] : [
      createAgentInteractionEvent("agent.society.formed", {
        id: input.idGen(), society: snapshot.society, timestamp: snapshot.society.createdAt,
        metadata: { societyId, goal },
      }),
    ],
    startedAt: input.startedAt,
    endedAt,
    metadata: { societyId, goal, protocol: input.protocol, terminatedBy, phase: "planning" },
  };
  // The receipt builder requires a nonempty plan. Gate the unfinished planning operation itself;
  // do not turn this receipt-only work item into a delegated-task event in the returned trace.
  const plan = createAgentOrchestrationPlan({
    objective: goal,
    initiator: { id: societyId, kind: "agent", agentId: societyId },
    participants: [{ endpoint: { id: societyId, kind: "agent" }, role: "integrator", required: true }],
    workItems: [{
      id: "society-planning", title: "Plan the society run", objective: goal, ownerId: societyId,
      dependsOn: [], successCriteria: ["A dispatchable society plan is available"],
      expectedEvidence: ["society-plan"], priority: "normal",
    }],
    mergeStrategy: "owner_integrates",
    createdAt: input.startedAt,
  });
  return {
    protocol: input.protocol,
    societyId,
    goal,
    mergedArtifact: "",
    orchestrationReceipt: createAgentOrchestrationReceipt({ plan, trace, evidenceRefs: [], generatedAt: endedAt }),
    societyReceiptBundle: createAgentSocietySessionReceiptsFromTrace({
      trace, generatedAt: endedAt, includeSocietyIds: [societyId],
    }),
    status: "failed",
    terminatedBy,
    ...(input.wallClockIsDefault ? {
      terminationDiagnostics: [societyWallClockDefaultDiagnostic(input.maxWallClockMs, "termination.maxWallClockMs")],
    } : {}),
    totalAttempts: 0,
    redelegatedSubtaskIds: [],
    dispatchedSubtasks: [],
    subtaskExecution: [],
    ...(snapshot.formation !== undefined ? { formation: snapshot.formation } : {}),
    trace,
  };
}
