/**
 * Why the free web search, which needs no key, gave no answer. `refused`: the site does not serve this computer.
 * `blocked`: it was asked too often and answers again after some minutes. `too_many`: Omega did not ask it, because more
 * searches wait than it takes in a minute. `no_answer`: anything else, such as a network that is down. Internal: a
 * surface knows it by the `reason` of the tool's result.
 */
export type FreeSearchReason =
  "free_search_refused" | "free_search_blocked" | "free_search_too_many" | "free_search_no_answer";

/** The error of the free search: its message is for whoever calls the port, `forModel` is what the tool answers. */
export class FreeSearchError extends Error {
  constructor(
    message: string,
    readonly reason: FreeSearchReason,
    readonly forModel: string,
    /** What the site answered, for a person who looks for the cause. */
    readonly detail: string,
  ) {
    super(message);
    this.name = "FreeSearchError";
  }
}
