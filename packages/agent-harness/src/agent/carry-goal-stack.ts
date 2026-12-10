// Opt-in cross-turn GoalStack carry for single-agent harness runs.
import {
  GoalStack,
  RuntimeContextManager,
  type ModelProvider,
  type TraceSink
} from "@omega/core";
import type { AgentTaskInput } from "./contract.js";
import type { OrganWiring } from "./organs.js";
import type { HarnessProfile } from "./profiles.js";

export interface CarriedGoalStackState {
  readonly stack: GoalStack;
  readonly sessionId: string;
  readonly ignoredReason?: "session_mismatch";
}

export type CarriedGoalStackResolution =
  | { readonly ok: true; readonly value: CarriedGoalStackState | undefined }
  | { readonly ok: false; readonly message: string };

const PASSIVE_GOAL_STACK_THRESHOLDS = {
  compactAtTokenFraction: Number.POSITIVE_INFINITY,
  consolidateAtEpisodicPressure: Number.POSITIVE_INFINITY,
  stuckRepeatCount: Number.POSITIVE_INFINITY,
  stallTurns: Number.POSITIVE_INFINITY,
  maxFreshStarts: 0
} as const;

export function resolveCarriedGoalStack(
  profile: HarnessProfile,
  task: AgentTaskInput
): CarriedGoalStackState | undefined {
  const flag = Object.hasOwn(profile, "carryGoalStack") ? profile.carryGoalStack : undefined;
  if (flag !== undefined && typeof flag !== "boolean") {
    throw new TypeError(`carryGoalStack must be a boolean when set; got ${JSON.stringify(flag)}`);
  }
  if (flag !== true) return undefined;
  const rawSession = Object.hasOwn(task, "sessionId") && typeof task.sessionId === "string" && task.sessionId.trim().length > 0
    ? task.sessionId
    : undefined;
  const sessionId = rawSession ?? task.taskId;
  const inputSnapshot = Object.hasOwn(task, "goalStack") ? task.goalStack : undefined;
  if (inputSnapshot === undefined) return { stack: new GoalStack(), sessionId };
  const restored = GoalStack.restore(inputSnapshot);
  const snapshotSessionId = Object.hasOwn(inputSnapshot as object, "sessionId")
    ? (inputSnapshot as { readonly sessionId?: string }).sessionId
    : undefined;
  if (snapshotSessionId !== undefined && snapshotSessionId !== sessionId) {
    return { stack: new GoalStack(), sessionId, ignoredReason: "session_mismatch" };
  }
  return { stack: restored, sessionId };
}

export function tryResolveCarriedGoalStack(
  profile: HarnessProfile,
  task: AgentTaskInput
): CarriedGoalStackResolution {
  try {
    return { ok: true, value: resolveCarriedGoalStack(profile, task) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function attachCarriedGoalStack(
  organs: OrganWiring,
  provider: ModelProvider,
  goalStack: GoalStack
): OrganWiring {
  const existing = Object.hasOwn(organs, "contextManager") ? organs.contextManager : undefined;
  const contextManager = existing !== undefined
    ? existing.withGoalStack(goalStack)
    : new RuntimeContextManager({
        thresholds: PASSIVE_GOAL_STACK_THRESHOLDS,
        model: provider,
        goalStack,
        engageMinTokens: Number.POSITIVE_INFINITY
      });
  return { ...organs, contextManager };
}

export function recordIgnoredGoalStackSnapshot(
  traceSink: TraceSink | undefined,
  carried: CarriedGoalStackState | undefined,
  task: AgentTaskInput
): void {
  if (traceSink === undefined || carried === undefined) return;
  const reason = Object.hasOwn(carried, "ignoredReason") ? carried.ignoredReason : undefined;
  if (reason === undefined) return;
  try {
    void Promise.resolve(traceSink.record({
      id: `goal-stack-ignored:${task.taskId}`,
      traceId: task.taskId,
      runId: task.taskId,
      kind: "goal_stack.snapshot_ignored",
      timestamp: new Date().toISOString(),
      data: { reason, sessionId: carried.sessionId }
    })).catch(() => undefined);
  } catch {
    // Observers cannot abort a run.
  }
}
