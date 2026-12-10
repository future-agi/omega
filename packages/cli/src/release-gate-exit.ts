/**
 * ONE exit-code law for release operations that can refuse themselves.
 *
 * A release command whose payload says `status: "blocked", passed: false` and
 * whose process exits 0 is not a gate: automation chaining on `$?` cannot tell
 * a refused mutation from a completed one, so the refusal is invisible exactly
 * where it matters. The mapping below is stated once and imported by every
 * command that applies or rolls back a policy, so the codes cannot drift.
 *
 * THE LAW
 *
 *  1. An EXECUTION that did not pass exits {@link RELEASE_GATE_EXIT_BLOCKED}.
 *     `--execute` asks for a real mutation; a blocked, pending-approval or
 *     otherwise failed execution performed none, and says so with a nonzero
 *     code whether or not `--check` was passed. Approval does not change this:
 *     an approved-but-blocked execution still mutated nothing.
 *  2. A PREVIEW (no `--execute`) exits 0 by default, because a preview that
 *     reports "this would be blocked" did its job. Under `--check` it adopts
 *     rule 1, so the same command is usable as a CI gate.
 *  3. Everything else exits 0.
 *
 * `passed` is the authority, not `status`: a record whose status vocabulary
 * grows a new refusing value keeps failing closed without editing this file.
 */

/** Exit code for a release operation that reported a refused or failed outcome. */
export const RELEASE_GATE_EXIT_BLOCKED = 1;

/** The subset of an application/rollback record this law reads. */
export interface ReleaseGateOutcome {
  /** `"apply"` when the caller asked for a real mutation (`--execute`). */
  readonly mode: "dry_run" | "apply";
  /** The record's own verdict, e.g. `"ready" | "dry_run" | "pending_approval" | "blocked"`. */
  readonly status: string;
  /** Whether the operation actually completed what it was asked to do. */
  readonly passed: boolean;
}

export interface ReleaseGateExitOptions {
  /** True when the caller passed `--check` (opt into gating a preview). */
  readonly check: boolean;
}

/**
 * Map a release application/rollback outcome onto a process exit code.
 * See the module comment for the three rules this implements.
 */
export function releaseGateExitCode(
  outcome: ReleaseGateOutcome,
  options: ReleaseGateExitOptions
): number {
  if (outcome.passed) {
    return 0;
  }
  if (outcome.mode === "apply" || options.check) {
    return RELEASE_GATE_EXIT_BLOCKED;
  }
  return 0;
}

/** Human-readable reason for a nonzero code, for the non-JSON output path. */
export function releaseGateExitReason(
  outcome: ReleaseGateOutcome,
  options: ReleaseGateExitOptions
): string | undefined {
  if (releaseGateExitCode(outcome, options) === 0) {
    return undefined;
  }
  return outcome.mode === "apply"
    ? `Blocked execution: status=${outcome.status}, passed=false; nothing was applied (exit ${RELEASE_GATE_EXIT_BLOCKED}).`
    : `--check: preview status=${outcome.status}, passed=false (exit ${RELEASE_GATE_EXIT_BLOCKED}).`;
}
