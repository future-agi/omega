// WorkflowEvalJudgeSpec: id, kind, weight, threshold, required and params. One deliberation check,
// scored three ways over the council's records.
import type { WorkflowEvalJudgeSpec } from "@omega/core";
import { judgeOnSociety } from "../../society-trace.ts";

export async function main() {
  const deliberation: WorkflowEvalJudgeSpec = {
    kind: "workflow.agent.deliberation", // (1)
    params: { min: 2, stances: ["support", "concern", "block"] } // (2)
  };
  const results = await judgeOnSociety([
    deliberation,
    { ...deliberation, threshold: 0.6 }, // (3)
    { ...deliberation, id: "council.talk", weight: 2, required: false } // (4)
  ]);
  return results.map((result) =>
    `${result.id}: score ${result.score.toFixed(2)}, passed=${result.passed}, ` +
    `weight ${result.weight}, required=${result.required}`);
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
