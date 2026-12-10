/**
 * Human (or host) review of a society's plan between decomposition and dispatch.
 *
 * `runSociety` calls `SocietyRuntimeOptions.reviewPlan` once, after the plan's lanes and waves are known and
 * before any member runs. The reviewer approves the plan, rejects it (nothing is dispatched and the run throws
 * {@link SocietyPlanRejectedError}), or returns edited lanes, which are checked here and re-planned into waves.
 */
import type { InteractionTrace } from "./agent-communication.js";
import type { OrderedSubtask } from "./tb-task-decomposition.js";

/** What the reviewer sees: the lanes the society is about to dispatch, in wave order. */
export interface SocietyPlanReview {
  /** The goal the society runs. */
  readonly goal: string;
  /** The lanes as they would be dispatched. */
  readonly subtasks: readonly OrderedSubtask[];
  /** Lane ids grouped into waves; a wave starts when every earlier wave has finished. */
  readonly waves: readonly (readonly string[])[];
  /** True when no plan survived decomposition and the runtime substituted its own fallback lanes. */
  readonly substituted: boolean;
}

/** The reviewer's answer. */
export type SocietyPlanReviewDecision =
  | { readonly decision: "approve"; readonly reason?: string }
  | { readonly decision: "reject"; readonly reason?: string }
  | { readonly decision: "edit"; readonly subtasks: readonly OrderedSubtask[]; readonly reason?: string };

/** Reviews a plan before dispatch. May be async, for example to wait for a person. */
export type SocietyPlanReviewer = (plan: SocietyPlanReview) => SocietyPlanReviewDecision | Promise<SocietyPlanReviewDecision>;

/**
 * What `runSociety` records about the review: on the result (`planReview`, approve or edit), on
 * {@link SocietyPlanRejectedError} (reject), and as a `plan-review` `agent.society.decision` trace event.
 */
export interface SocietyPlanReviewRecord {
  readonly decision: "approve" | "edit" | "reject";
  readonly reason?: string;
  /** The lane ids proposed before the review. */
  readonly proposedSubtaskIds: readonly string[];
  /** The lane ids dispatched after it; empty when the plan was rejected. */
  readonly dispatchedSubtaskIds: readonly string[];
}

/**
 * Thrown by `runSociety` when `reviewPlan` rejects the plan. No member has run. The error carries the
 * audit record: `planReview` (the rejection, with the proposed lane ids) and `trace`, the run's
 * interaction trace up to the rejection (the society's formation and the `plan-review` decision event).
 */
export class SocietyPlanRejectedError extends Error {
  readonly reason: string | undefined;
  readonly proposedSubtaskIds: readonly string[];
  /** The rejection as recorded, with `decision: "reject"` and no dispatched lanes. */
  readonly planReview: SocietyPlanReviewRecord;
  /** The run's interaction trace up to the rejection. */
  readonly trace: InteractionTrace;

  constructor(planReview: SocietyPlanReviewRecord, trace: InteractionTrace) {
    const reason = planReview.reason;
    super(`Society plan rejected by reviewPlan${reason !== undefined && reason.length > 0 ? `: ${reason}` : ""}. Nothing was dispatched.`);
    this.name = "SocietyPlanRejectedError";
    this.reason = reason;
    this.proposedSubtaskIds = [...planReview.proposedSubtaskIds];
    this.planReview = planReview;
    this.trace = trace;
  }
}

/** The `plan-review` metadata `runSociety` puts on its `agent.society.decision` trace event. */
export function societyPlanReviewEventMetadata(record: SocietyPlanReviewRecord): {
  readonly kind: "plan-review";
  readonly decision: SocietyPlanReviewRecord["decision"];
  readonly reason?: string;
  readonly proposedSubtaskIds: string[];
  readonly dispatchedSubtaskIds: string[];
} {
  return {
    kind: "plan-review",
    decision: record.decision,
    ...(record.reason !== undefined ? { reason: record.reason } : {}),
    proposedSubtaskIds: [...record.proposedSubtaskIds],
    dispatchedSubtaskIds: [...record.dispatchedSubtaskIds],
  };
}

const SUBTASK_ROLES = new Set(["explore", "implement", "test", "fix", "package", "review"]);

/**
 * Check edited lanes before they are dispatched: at least one lane; unique, non-empty ids; a known role, an
 * objective and a success criterion on each; every dependency names another lane; and no dependency cycle.
 * Throws `RangeError` naming the first problem. Returns the lanes in dependency order.
 */
export function validateEditedSocietyPlan(subtasks: readonly OrderedSubtask[]): readonly OrderedSubtask[] {
  if (!Array.isArray(subtasks) || subtasks.length === 0) {
    throw new RangeError("reviewPlan edit must return at least one subtask.");
  }
  const ids = new Set<string>();
  for (const subtask of subtasks) {
    if (typeof subtask.id !== "string" || subtask.id.trim().length === 0) {
      throw new RangeError("reviewPlan edit: every subtask needs a non-empty id.");
    }
    if (ids.has(subtask.id)) {
      throw new RangeError(`reviewPlan edit: duplicate subtask id ${JSON.stringify(subtask.id)}.`);
    }
    ids.add(subtask.id);
    if (!SUBTASK_ROLES.has(subtask.role)) {
      throw new RangeError(`reviewPlan edit: subtask ${JSON.stringify(subtask.id)} has unknown role ${JSON.stringify(subtask.role)}.`);
    }
    if (typeof subtask.objective !== "string" || subtask.objective.trim().length === 0) {
      throw new RangeError(`reviewPlan edit: subtask ${JSON.stringify(subtask.id)} needs an objective.`);
    }
    if (typeof subtask.successCriterion !== "string" || subtask.successCriterion.trim().length === 0) {
      throw new RangeError(`reviewPlan edit: subtask ${JSON.stringify(subtask.id)} needs a successCriterion.`);
    }
  }
  for (const subtask of subtasks) {
    for (const dependency of subtask.dependsOn ?? []) {
      if (!ids.has(dependency) || dependency === subtask.id) {
        throw new RangeError(`reviewPlan edit: subtask ${JSON.stringify(subtask.id)} depends on unknown subtask ${JSON.stringify(dependency)}.`);
      }
    }
  }
  // Topological order (Kahn); anything left over is on a cycle.
  const ordered: OrderedSubtask[] = [];
  const placed = new Set<string>();
  let remaining: OrderedSubtask[] = subtasks.map((subtask) => ({ ...subtask, dependsOn: [...(subtask.dependsOn ?? [])] }));
  while (remaining.length > 0) {
    const ready = remaining.filter((subtask) => subtask.dependsOn.every((dependency) => placed.has(dependency)));
    if (ready.length === 0) {
      throw new RangeError(`reviewPlan edit: dependency cycle among ${remaining.map((subtask) => JSON.stringify(subtask.id)).join(", ")}.`);
    }
    for (const subtask of ready) {
      ordered.push(subtask);
      placed.add(subtask.id);
    }
    remaining = remaining.filter((subtask) => !placed.has(subtask.id));
  }
  return ordered;
}
