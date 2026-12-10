// The "From an eval run" variation of "Turn a trace into feedback": record a replay in the eval
// store, so `omega learning feedback-from-eval` can learn from its failed cases.
import { readFileSync } from "node:fs";
import {
  FileEvalRegistry,
  parseAgentSpec,
  type EvalSuite,
  type EvalSuiteResult
} from "@omega/core";

export async function recordReplay(suite: EvalSuite, result: EvalSuiteResult) {
  const agent = parseAgentSpec(JSON.parse(readFileSync("omega.agent.json", "utf8")));
  const registry = new FileEvalRegistry(".omega/evals.json");
  const record = await registry.recordRun({ suite, agent, result, label: "service-down" });
  return record.id; // (1)
}
