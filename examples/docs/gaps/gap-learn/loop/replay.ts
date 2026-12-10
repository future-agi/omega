// Replay older tasks against forgetting: a replay set built from an earlier loop's held-out rows and
// a captured regression suite, and the replay gate that refuses a candidate that fails one of them.
import {
  assembleReplaySet,
  runOmegaSelfLearningReplayGate,
  weakTaskDatasetRowsFromLearningExperiences,
  type EvalSuite
} from "@omega/core";
import { failedCase } from "./smallest.ts";

const AT = "2026-09-27T09:00:00.000Z";

export async function main() {
  const shippingHeldOut = weakTaskDatasetRowsFromLearningExperiences([
    failedCase("How fast is standard shipping?", "2 business days"),
    failedCase("Do you ship abroad?", "EU only")
  ], { createdAt: AT });
  const refundSuite: EvalSuite = {
    id: "refund-window",
    name: "Refunds within 30 days",
    cases: [{
      id: "window", input: "Can I return a lamp?",
      judges: [{ kind: "output.contains", params: { text: "30 days" } }]
    }],
    metadata: { capability: "refunds" }
  };
  const replaySet = assembleReplaySet({ // (1)
    holdoutRows: shippingHeldOut.map((row) => ({ row, loopId: "loop-1" })),
    regressionSuites: [{ suite: refundSuite, loopId: "loop-1" }]
  });
  for (const fixture of replaySet) {
    console.log(`${fixture.kind} ${fixture.capability}: ${fixture.label}`);
  }

  const candidatePassed = new Map([ // (2)
    ["How fast is standard shipping?", true],
    ["Do you ship abroad?", false],
    ["Refunds within 30 days", true]
  ]);
  const evaluate = (fixture: { label: string }) => ({
    passed: candidatePassed.get(fixture.label) ?? false
  });
  const strict = runOmegaSelfLearningReplayGate({ replaySet, evaluate, at: AT });
  const tolerant = runOmegaSelfLearningReplayGate({
    replaySet, evaluate, at: AT,
    maxRegressionFraction: 0.5 // (3)
  });
  console.log(`strict: ${strict.decision} (regressed: ${strict.regressedCapabilities.join(", ")})`);
  console.log(`maxRegressionFraction 0.5: ${tolerant.decision}`);
  return { replaySet, strict, tolerant };
}

if (process.argv[1] === import.meta.filename) await main();
