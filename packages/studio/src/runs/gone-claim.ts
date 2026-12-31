// The claim of a Studio process that is gone: one concern. A decision or a Continue claims the run's core record, and then its
// attempt begins. A process that ends between the two leaves the claim behind, and every later answer would be refused for ever as
// "already being resumed". Core's claim names the process and the machine, so one that is certainly gone gives the run back.

import { hostname } from "node:os";
import { isJsonObject } from "@omega/studio-protocol";
import {
  releaseWorkflowRunClaim,
  WORKFLOW_RUN_CLAIM_METADATA_KEY,
  workflowRunClaimId,
  type WorkflowRunRecord,
  type WorkflowRunStore,
} from "@omega/core";
import { ownField } from "../own-fields.js";

/** Whether the process that took the record's claim is certainly gone: Studio's own claim, made on this machine by a process that is no more. */
function claimerIsGone(record: WorkflowRunRecord): boolean {
  const marker =
    record.metadata === undefined
      ? undefined
      : ownField(record.metadata, WORKFLOW_RUN_CLAIM_METADATA_KEY);
  if (!isJsonObject(marker)) return false;
  const [source, host, pid, at] = ["source", "ownerHost", "ownerPid", "claimedAt"].map((key) =>
    ownField(marker, key),
  );
  if (
    typeof source !== "string" ||
    !source.startsWith("omega-studio") ||
    host !== hostname() ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0
  )
    return false;
  // A container gives each start the same process id: a claim older than this process is not its own.
  if (pid === process.pid) return typeof at === "string" && Date.parse(at) < performance.timeOrigin;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Releases the claim on a waiting run when its process is gone. The caller has checked that no attempt began under it. False
 * when there is none to release, or when its process may still be there.
 */
export async function releaseGoneClaim(runs: WorkflowRunStore, runId: string): Promise<boolean> {
  const record = await runs.get(runId);
  const claimId = workflowRunClaimId(record);
  return (
    record !== undefined &&
    claimId !== undefined &&
    claimerIsGone(record) &&
    (await releaseWorkflowRunClaim(runs, runId, claimId))
  );
}
