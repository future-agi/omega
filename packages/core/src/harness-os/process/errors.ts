/**
 * Error model for the agent process kernel: a coded base error and the two specialized errors.
 * Every rejection carries a machine-readable {@link AgentProcessErrorCode} and mutates nothing.
 */

import type { AgentProcessStatus } from "../../harness-os-contracts.js";
import type { JsonObject } from "../../types.js";

/** Machine-readable error codes carried by every error this module throws. */
export type AgentProcessErrorCode =
  | "process_not_found"
  | "illegal_transition"
  | "duplicate_process_id"
  | "terminal_process"
  | "invalid_identity"
  | "invalid_budget"
  | "invalid_spend"
  | "invalid_argument"
  | "unsupported_snapshot_version"
  | "invalid_snapshot"
  | "process_tree_cycle"
  | "retry_limit_exceeded";

/** Base error for the process kernel; carries a machine-readable `code`. */
export class AgentProcessError extends Error {
  readonly code: AgentProcessErrorCode;
  readonly details?: JsonObject;
  constructor(code: AgentProcessErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.name = "AgentProcessError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** Thrown when an operation targets an unknown process id (`code: "process_not_found"`). */
export class AgentProcessNotFoundError extends AgentProcessError {
  readonly processId: string;
  constructor(processId: string) {
    super("process_not_found", `Agent process not found: ${processId}`, { processId });
    this.name = "AgentProcessNotFoundError";
    this.processId = processId;
  }
}

/** Thrown when a lifecycle op is illegal from the current status (`code: "illegal_transition"`). */
export class AgentProcessTransitionError extends AgentProcessError {
  readonly processId: string;
  readonly operation: string;
  readonly from: AgentProcessStatus;
  constructor(processId: string, operation: string, from: AgentProcessStatus, legal: readonly AgentProcessStatus[]) {
    super(
      "illegal_transition",
      `Illegal agent-process transition: cannot ${operation} process ${processId} from status "${from}" ` +
        `(legal from: ${legal.length > 0 ? legal.join(", ") : "none"}).`,
      { processId, operation, from, legalFrom: [...legal] }
    );
    this.name = "AgentProcessTransitionError";
    this.processId = processId;
    this.operation = operation;
    this.from = from;
  }
}
