// Phase 12B — Flagship Work Agent — typed, fail-closed errors.
//
// Every refusal is a coded error (Constitution Article II): a config that violates the safety floor,
// names an unknown category/action class, grants outside a category's allowlist, or is structurally
// invalid throws a WorkAgentError with a machine-readable code — never a bare string and never a
// silent degrade.

/** Machine-readable work-agent error codes. */
export type WorkAgentErrorCode =
  | "floor_violation" // an always-ask action class / category tier was configured below its require-approval floor
  | "unknown_category" // a work-category id that is not one of the seven
  | "unknown_action_class" // an always-ask action class that is not on the floor list
  | "grant_out_of_category" // a tool/skill grant whose id is not in the category's declared allowlist
  | "invalid_config" // structurally invalid harness/agent options (incl. a bare-opinion category that is not read-only)
  | "incomplete_categories"; // the category table is missing one of the seven (defensive self-check)

/** A typed, coded work-agent error. */
export class WorkAgentError extends Error {
  readonly code: WorkAgentErrorCode;
  readonly detail?: unknown;

  constructor(code: WorkAgentErrorCode, message: string, detail?: unknown) {
    super(message);
    this.name = "WorkAgentError";
    this.code = code;
    if (detail !== undefined) {
      this.detail = detail;
    }
  }
}

/** Narrowing guard for {@link WorkAgentError}. Pass a `code` to also assert the specific refusal class. */
export function isWorkAgentError(value: unknown, code?: WorkAgentErrorCode): value is WorkAgentError {
  return value instanceof WorkAgentError && (code === undefined || value.code === code);
}
