// A run's events without the many: one concern. A run whose model streams has hundreds of events for each answer, one for each
// piece, and a long workflow's checkpointed events hold every step so far. A run's record (summary/run-record.ts), which each row
// of a list of runs shows, is worked out from the few others, so it reads those alone: a page of runs then takes the time of
// their calls, not of every word their models said.

import { STUDIO_MODEL_DELTA_EVENT_KIND } from "@omega/studio-protocol";
import type { StudioLoggedEvent } from "./event-log.js";

/** The kinds of event that are left out. */
export const BULK_EVENT_KINDS = [
  "workflow.model.stream",
  STUDIO_MODEL_DELTA_EVENT_KIND,
  "workflow.checkpointed",
] as const;

// It is a log's third argument, which its type does not name: a patch adds nothing to the types of `@omega/studio`. A log that
// does not look at it (another store's, a test's) answers with every event, which is right as well.
type List<Answer> = (runId: string, afterSeq: number, without: "bulk") => Answer;

/** The run's events in order, without those of BULK_EVENT_KINDS. */
export function listWithoutBulk<
  Answer extends readonly StudioLoggedEvent[] | Promise<readonly StudioLoggedEvent[]>,
>(log: { list(runId: string, afterSeq?: number): Answer }, runId: string): Answer {
  return (log.list as unknown as List<Answer>).call(log, runId, 0, "bulk");
}

/** Whether a call of a log's `list` asked for that: `given` is the call's `arguments`. */
export function leavesBulkOut(given: ArrayLike<unknown>): boolean {
  return given[2] === "bulk";
}
