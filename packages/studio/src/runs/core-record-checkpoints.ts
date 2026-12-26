// Core's SQLite workflow run store can write a run's checkpoints delta-encoded (`workflowCheckpointEncoding: "delta"`):
// the first checkpoint whole, each later one as its change from the one before. Core's own reads decode them. Studio
// code that reads core's `payload_json` straight from the table, instead of through the store, decodes here before it
// copies or slices the checkpoints, so it never keeps a delta without the checkpoint it is relative to.

import { isWorkflowRunRecord, normalizeWorkflowRunRecord } from "@omega/core";

/**
 * The parsed record with full checkpoints, decoded the way core's stores read them. A record whose checkpoints are
 * already full (every record core writes by default), or a value that is not a core run record with object
 * checkpoints, comes back as the same object, so serializing it again gives the same bytes.
 */
export function coreRecordWithFullCheckpoints<T>(parsed: T): T {
  if (
    !isWorkflowRunRecord(parsed) ||
    !parsed.run.checkpoints.every(
      (checkpoint: unknown) => typeof checkpoint === "object" && checkpoint !== null,
    )
  )
    return parsed;
  const checkpoints = normalizeWorkflowRunRecord(parsed).run.checkpoints;
  if (checkpoints === parsed.run.checkpoints) return parsed;
  return { ...parsed, run: { ...parsed.run, checkpoints } };
}
