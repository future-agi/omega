// Remember what failed: a refusal archived in a file, and the next run on the same evidence and
// base model told to skip it, while new evidence or another base model trains.
import { join } from "node:path";
import { FileOmegaNegativeLearningStore } from "@omega/core";

export async function main(dir: string) {
  const file = join(dir, "negative-learning.json");
  const tonight = new FileOmegaNegativeLearningStore(file); // (1)
  await tonight.record({
    cohortFingerprint: "cohort-refunds-7f3a",
    baseModel: "gpt-4o-mini",
    candidateModelId: "ftjob-refunds-2",
    regressionReasons: ["replay: shipping regressed"],
    recordedAt: "2026-09-27T02:00:00.000Z"
  });

  const tomorrow = new FileOmegaNegativeLearningStore(file); // (2)
  const checks: [string, string, string][] = [
    ["same evidence, same base", "cohort-refunds-7f3a", "gpt-4o-mini"],
    ["new evidence", "cohort-refunds-91c0", "gpt-4o-mini"],
    ["another base model", "cohort-refunds-7f3a", "claude-sonnet-4-6"]
  ];
  for (const [label, cohortFingerprint, baseModel] of checks) {
    const skip = await tomorrow.shouldSkip({ cohortFingerprint, baseModel }); // (3)
    console.log(`${label.padEnd(25)} skip ${skip}`);
  }
  const [entry] = await tomorrow.list({ baseModel: "gpt-4o-mini" });
  console.log(`archived: ${entry?.candidateModelId}, ${entry?.regressionReasons.join("; ")}`);
  return { entry };
}
