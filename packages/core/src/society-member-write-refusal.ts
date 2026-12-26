/** The code of a refusal: only the lead may write files, so a member whose task includes writing was not started. */
export const MEMBER_WRITE_REFUSAL_REASON = "mutation_requires_root";

/**
 * Throw this from a `workerExecutor` that does not start a member because its task includes writing a file and only
 * the lead may write. `delegate_to_society` then tells the lead why, and lets it send such members again once. Text
 * that a member returns is never taken for this refusal.
 */
export class MemberWriteRefusedError extends Error {
  readonly code = MEMBER_WRITE_REFUSAL_REASON;

  constructor() {
    super(`not started: only the lead may write files (${MEMBER_WRITE_REFUSAL_REASON})`);
    this.name = "MemberWriteRefusedError";
  }
}
