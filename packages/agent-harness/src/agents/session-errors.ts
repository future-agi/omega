/** Why a named session refused or could not record a run. */
export type OmegaAgentSessionErrorCode =
  | "invalid_id" | "unsafe_path" | "busy" | "interrupted" | "corrupt" | "unsupported_version"
  | "mismatch" | "limit" | "storage" | "claim_lost" | "integrity"
  /** Durable approvals: a new task for a session waiting on a decision, or a resume of one that is not (or no longer) waiting on that decision. */
  | "suspended" | "not_suspended";

/**
 * A named-session failure. `phase: "open"` errors are thrown by `run`/`stream` before any model or
 * tool call; later phases surface as a `failed` run whose session status says what was recorded.
 */
export class OmegaAgentSessionError extends Error {
  constructor(
    readonly code: OmegaAgentSessionErrorCode,
    readonly sessionId: string,
    problem: string,
    readonly recovery: string,
    readonly phase: "open" | "commit" | "finish" = "open",
    readonly statePath?: string
  ) {
    super(`Omega Agents session ${JSON.stringify(sessionId)}: ${problem}. ${recovery}`);
    this.name = "OmegaAgentSessionError";
  }
}
