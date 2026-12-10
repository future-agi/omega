/**
 * The typed syscall denial. A default-deny decision throws {@link SyscallDenied}, which the runtime tool
 * loop surfaces as a model-repairable tool error (the tool never executes). It carries the full
 * {@link SyscallDecision} plus the unmet requirement/grant, so both the caller and the audit trail can
 * see WHICH capability was missing — not a generic "forbidden".
 */

import type { ToolPermissionGrant, ToolPermissionRequirement } from "../../types.js";
import type { SyscallDecision } from "./types.js";

/** Machine-readable codes carried by every error this module throws. */
export type SyscallErrorCode = "syscall_denied";

/** Base error for the syscall boundary; carries a machine-readable `code`. */
export class SyscallError extends Error {
  readonly code: SyscallErrorCode;
  constructor(code: SyscallErrorCode, message: string) {
    super(message);
    this.name = "SyscallError";
    this.code = code;
  }
}

/**
 * Thrown when a syscall is DENIED (`code: "syscall_denied"`). The default-deny outcome of the syscall
 * table: a required capability the principal was not granted. `unmetRequirement`/`unmetGrant` name the
 * exact missing capability so the runtime can render an honest "not permitted for this agent" result.
 */
export class SyscallDenied extends SyscallError {
  readonly decision: SyscallDecision;
  readonly unmetRequirement?: ToolPermissionRequirement;
  readonly unmetGrant?: ToolPermissionGrant;
  constructor(decision: SyscallDecision) {
    super("syscall_denied", decision.reason);
    this.name = "SyscallDenied";
    this.decision = decision;
    if (decision.unmet !== undefined) {
      this.unmetRequirement = decision.unmet.requirement;
      this.unmetGrant = decision.unmet.grant;
    }
  }
}

/** True when `value` is a {@link SyscallDenied} — for the runtime loop to branch on a syscall denial. */
export function isSyscallDenied(value: unknown): value is SyscallDenied {
  return value instanceof SyscallDenied;
}
