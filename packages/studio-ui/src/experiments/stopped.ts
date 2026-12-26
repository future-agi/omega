// What the page says of a test run that was stopped: one concern, pure. The server then counts every test as done and says why
// one has no score in its own words; the page counts those with a score, and says it in the words of the Stop button.

import {
  type StudioExperimentResult,
  type StudioExperimentSummary,
  studioExperimentProgress,
} from "@omega/studio-protocol/client";

/** "2 of 30": how far a test run is. Of a stopped one: how many tests have a score. */
export function testRunProgress(
  run: Pick<StudioExperimentSummary, "status" | "done" | "total" | "scored">,
): string {
  return run.status === "cancelled"
    ? `${run.scored} of ${run.total} scored`
    : studioExperimentProgress(run);
}

/** Why a test of a stopped run has no score, or undefined for any other reason. */
export function stoppedWords(result: Pick<StudioExperimentResult, "error">): string | undefined {
  const error = result.error ?? "";
  if (!error.startsWith("Experiment was cancelled")) return undefined;
  if (error.includes("before this row ran"))
    return "It had not started when the test run was stopped.";
  if (error.includes("waiting for a person"))
    return "It was waiting for you when the test run was stopped.";
  return "It was running when the test run was stopped.";
}
