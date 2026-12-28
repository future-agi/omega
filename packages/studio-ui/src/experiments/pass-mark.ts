// How many of a test's checks it needs to pass (an experiment's `passMark`), between the number a person picks and the part of the
// score the server compares with: one concern, pure. The score is the mean of the checks, so 2 of 3 is two thirds of it.

import type { StudioExperimentSummary } from "@omega/studio-protocol/client";

export const passMarkOf = (needed: number, checks: number): number => needed / checks;

/** "Passes with 2 of 3 checks"; a mark that is no whole number of them, given through the API, as a percentage. Nothing for all. */
export function passMarkWords(
  experiment: Pick<StudioExperimentSummary, "passMark">,
  checks: number,
): string | undefined {
  const mark = experiment.passMark;
  if (mark === undefined || mark >= 1) return undefined;
  const needed = Math.round(mark * checks);
  return needed > 0 && passMarkOf(needed, checks) === mark
    ? `Passes with ${needed} of ${checks} checks`
    : `Passes at ${Math.round(mark * 100)} % of the score`;
}
