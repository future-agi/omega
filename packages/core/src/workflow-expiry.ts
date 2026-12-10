/**
 * Expiring waits and approvals. A `wait` or `approval` step with `config.expiresAfterMs` records the
 * time it expires (`expiresAt`) on its waiting state. Nothing fires at that time: the next resume of
 * the run that brings no answer finds the time passed and takes `config.onExpire`, a default answer
 * (`{ value }`) or `"fail"` (the default).
 */
import type { AgentWorkflowNode, AgentWorkflowStepResult } from "./workflow.js";
import type { JsonObject, JsonValue } from "./types.js";

/** When a waiting step expires, and whether that time has passed. */
export interface WorkflowWaitExpiry {
  readonly expiresAt: string;
  readonly expired: boolean;
}

/**
 * The expiry of a wait or approval step with `config.expiresAfterMs`: the `expiresAt` an earlier wait
 * of this step recorded (so a resume that brings no answer does not restart the clock), else now plus
 * `expiresAfterMs`. Undefined for a step without `expiresAfterMs`.
 */
export function workflowWaitExpiry(
  node: AgentWorkflowNode,
  steps: readonly AgentWorkflowStepResult[],
  now: number = Date.now()
): WorkflowWaitExpiry | undefined {
  const afterMs = node.config?.expiresAfterMs;
  if (typeof afterMs !== "number" || !Number.isFinite(afterMs) || afterMs <= 0) {
    return undefined;
  }
  let recorded: string | undefined;
  for (let index = steps.length - 1; index >= 0 && recorded === undefined; index -= 1) {
    const step = steps[index]!;
    if (step.nodeId === node.id && step.status === "waiting" && typeof step.waiting?.expiresAt === "string") {
      recorded = step.waiting.expiresAt;
    }
  }
  const expiresAt = recorded ?? new Date(now + afterMs).toISOString();
  return { expiresAt, expired: Date.parse(expiresAt) <= now };
}

/**
 * The answer an expired step takes: `config.onExpire.value`, where a null approval decision rejects.
 * Throws when `onExpire` is `"fail"` or absent, which fails the step.
 */
export function expiredStepAnswer(node: AgentWorkflowNode, label: "Wait" | "Approval", expiresAt: string): JsonValue {
  const onExpire = node.config?.onExpire;
  if (isJsonObject(onExpire) && "value" in onExpire) {
    return onExpire.value ?? (label === "Approval" ? false : null);
  }
  throw new Error(`${label} step ${node.id} expired at ${expiresAt} with no answer.`);
}

/** The problems with a wait or approval step's `expiresAfterMs` and `onExpire`, as [config key, message]. */
export function workflowExpiryConfigIssues(config: JsonObject | undefined): Array<readonly ["expiresAfterMs" | "onExpire", string]> {
  const issues: Array<readonly ["expiresAfterMs" | "onExpire", string]> = [];
  const afterMs = config?.expiresAfterMs;
  const onExpire = config?.onExpire;
  if (afterMs !== undefined && !(typeof afterMs === "number" && Number.isFinite(afterMs) && afterMs > 0)) {
    issues.push(["expiresAfterMs", "expiresAfterMs must be a positive number of milliseconds."]);
  }
  if (onExpire !== undefined) {
    if (afterMs === undefined) {
      issues.push(["onExpire", "onExpire needs expiresAfterMs."]);
    } else if (onExpire !== "fail" && !(isJsonObject(onExpire) && "value" in onExpire)) {
      issues.push(["onExpire", 'onExpire must be "fail" or { value }.']);
    }
  }
  return issues;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
