/**
 * Typed errors for the managed-agents layer (Phase 11).
 *
 * Every fail-closed refusal in this layer throws a {@link ManagedAgentError} carrying a stable,
 * machine-readable {@link ManagedAgentErrorCode}. Callers (the workspace backend, tests, the CLI)
 * switch on `code`, never on the message string. Construction validation, illegal task transitions,
 * unknown/duplicate approvals, budget breaches, and missing dependencies all surface as coded errors
 * rather than warnings, per Constitution Articles II (fail-closed promotion) and III (illegal
 * lifecycle transitions are errors, not warnings).
 */

import type { JsonObject } from "../../types.js";

/** Stable error codes surfaced by the managed-agents layer. */
export type ManagedAgentErrorCode =
  // spec validation (11A)
  | "invalid_spec"
  | "invalid_schedule"
  | "invalid_budget"
  | "invalid_approval_policy"
  | "invalid_sandbox_policy"
  | "invalid_memory_scope"
  // registry (11B)
  | "agent_exists"
  | "agent_not_found"
  | "agent_inactive"
  | "version_conflict"
  // deployment (11B)
  | "agent_already_deployed"
  | "agent_not_deployed"
  | "agent_unavailable"
  | "sandbox_policy_mismatch"
  | "invalid_deployment_rollback"
  | "deployment_rollback_conflict"
  | "deployment_rollback_stale"
  | "deployment_rollback_in_progress"
  | "deployment_rollback_not_found"
  | "deployment_rollback_persistence_uncertain"
  | "deployment_rollback_failed"
  // task queue (11B)
  | "invalid_task_input"
  | "task_not_found"
  | "illegal_task_transition"
  | "task_not_awaiting"
  | "approval_not_found"
  | "approval_already_resolved"
  | "unauthorized_approver"
  | "budget_exceeded"
  | "model_spend_conflict"
  | "secret_injection_unavailable"
  | "secret_denied"
  // signal delivery (P-2): the code a managed run ends with when its task's ctx.signal is aborted; a process-table verb (kill, cancel, requestStop) does not reach a managed drive.
  | "task_canceled"
  // preemption (P-4): reserved for a scheduler preemption of a managed drive. Nothing raises it in this
  // release: a preemption pauses the process row, and a managed agent's drive reads no process status.
  | "task_preempted"
  // executor (11C)
  | "artifacts_unavailable"
  | "executor_failed";

/** A typed, coded error from the managed-agents layer. `details` is JSON-safe for logs/receipts. */
export class ManagedAgentError extends Error {
  readonly code: ManagedAgentErrorCode;
  readonly details?: JsonObject;

  constructor(code: ManagedAgentErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.name = "ManagedAgentError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** Narrowing guard: is `value` a {@link ManagedAgentError} (optionally with a specific code)? */
export function isManagedAgentError(value: unknown, code?: ManagedAgentErrorCode): value is ManagedAgentError {
  return value instanceof ManagedAgentError && (code === undefined || value.code === code);
}
