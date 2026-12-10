/**
 * Typed, machine-readable errors for the society mesh + scheduler plane.
 *
 * @module harness-os/society/errors
 */

import type { JsonObject } from "../../types.js";

/** Stable, machine-readable error codes. Callers branch on `code`, never on message text. */
export type SocietySchedulerErrorCode =
  | "INVALID_EVENT_KIND"
  | "MISSING_FIELD"
  | "INVALID_ARGUMENT"
  | "UNKNOWN_MEMBER"
  | "MEMBER_EXISTS"
  | "MEMBER_NOT_ACTIVE"
  | "NO_ACTIVE_MEMBER"
  | "WORK_ALREADY_ASSIGNED"
  | "UNKNOWN_ASSIGNMENT"
  | "ILLEGAL_ASSIGNMENT_TRANSITION"
  | "DESCALE_REFUSED"
  | "CAPACITY_EXCEEDED"
  | "UNKNOWN_COMMITMENT"
  | "COMMITMENT_NOT_OPEN"
  // 5D dissent + integration codes (additive; see dissent.ts / integration.ts).
  | "UNKNOWN_DISSENT"
  | "DISSENT_ALREADY_RESOLVED"
  | "UNADDRESSED_DISSENT"
  | "MISSING_MINORITY_REPORT"
  // Distributed society collaboration & approval gate codes (additive).
  | "UNAUTHORIZED_ACTOR"
  | "UNKNOWN_APPROVAL"
  | "APPROVAL_ALREADY_DECIDED";

/** Error thrown by this module. Every throw carries a stable {@link SocietySchedulerErrorCode}. */
export class SocietySchedulerError extends Error {
  readonly code: SocietySchedulerErrorCode;
  readonly details?: JsonObject;

  constructor(code: SocietySchedulerErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.name = "SocietySchedulerError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
    // Preserve prototype chain when compiled to ES5-ish targets.
    Object.setPrototypeOf(this, SocietySchedulerError.prototype);
  }
}

/** Type guard so consumers can narrow a caught error to a coded scheduler error. */
export function isSocietySchedulerError(value: unknown): value is SocietySchedulerError {
  return value instanceof SocietySchedulerError;
}
