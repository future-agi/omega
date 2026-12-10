// The learning loop's off-ramps: each stops before any model changes and still returns a record.
import {
  createOmegaSelfLearningLoopEchoEvaluator,
  runOmegaSelfLearningLoop,
  type RunOmegaSelfLearningLoopInput
} from "@omega/core";
import { failedCase } from "./smallest.ts";

const at = "2026-09-27T09:00:00.000Z";
const five = ["a", "b", "c", "d", "e"].map((x) => failedCase(`Question ${x}?`, `answer ${x}`));
const base: RunOmegaSelfLearningLoopInput = {
  experiences: five,
  baseModel: "gpt-4o-mini",
  policy: { minRowsPerCapability: 5, minTotalRows: 5 },
  holdoutRatio: 0.4,
  deps: { evaluate: createOmegaSelfLearningLoopEchoEvaluator("gpt-4o-mini") },
  rowOptions: { createdAt: at },
  at
};

export async function main() {
  const runs: Record<string, RunOmegaSelfLearningLoopInput> = {
    "four rows, five needed": { ...base, experiences: five.slice(0, 4) }, // (1)
    "holdoutRatio 0.1 of 5": { ...base, holdoutRatio: 0.1 }, // (2)
    "dispatchByAdaptationMode": { ...base, dispatchByAdaptationMode: true } // (3)
  };
  const receipts = [];
  for (const [label, input] of Object.entries(runs)) {
    const receipt = await runOmegaSelfLearningLoop(input);
    const trained = receipt.trainerResult !== undefined;
    console.log(`${label.padEnd(25)} ${receipt.stage} / ${receipt.outcome}, trained ${trained}`);
    receipts.push(receipt);
  }
  return receipts;
}

if (process.argv[1] === import.meta.filename) await main();
