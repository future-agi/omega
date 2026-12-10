// What each check said about a test's turn, in the page's words (STUDIO-10X §4 "a judge is a check", §6.15; verdict
// S1-r9 #3): one concern, pure. Core's reasons speak of workflows and nodes ("Workflow status was failed; expected
// succeeded."); the sheet says what the check asked and how the turn did ("Did not finish as Done: it failed"),
// naming a step by its name on the map and the word the answer had to mention. A check the page has no words for is
// said in core's reason. The judges of a result are in the order of the test run's checks (experiments/evaluators.ts).

import { studioEvaluatorUsesReference, type StudioExperimentEvaluator, type StudioExperimentJudgeScore, type StudioGraphDocument } from "@omega/studio-protocol/client";
import { nodeName } from "../graph/node-words.js";

const STATUS_WORDS: Readonly<Record<string, string>> = {
  failed: "it failed", cancelled: "it was stopped before it finished", waiting: "it was waiting for you", interrupted: "it was interrupted", paused: "it was paused",
  running: "it was still running", queued: "it never started"
};

/** One check's result in words. */
export function checkWords(judge: Pick<StudioExperimentJudgeScore, "kind" | "passed" | "reason">, evaluator: StudioExperimentEvaluator | undefined,
  graph: StudioGraphDocument | undefined): string {
  const params = (evaluator?.kind === judge.kind ? evaluator.params : undefined) ?? {};
  if (evaluator?.kind === judge.kind && studioEvaluatorUsesReference(evaluator)) {
    if (judge.kind === "output.exact") return judge.passed ? "The answer matches the reference output" : "The answer does not match the reference output";
    if (judge.kind === "output.contains") return judge.passed ? "The answer contains the reference output" : "The answer does not contain the reference output";
  }
  switch (judge.kind) {
    case "workflow.status": {
      if (judge.passed) return "Finished as Done";
      const actual = /status was (\w+)/.exec(judge.reason)?.[1];
      return `Did not finish as Done${actual === undefined ? "" : `: ${STATUS_WORDS[actual] ?? `it ended ${actual}`}`}`;
    }
    case "workflow.no_failed_steps": {
      if (judge.passed) return "Finished without a failed step";
      const failed = Number(/had (\d+) failed/.exec(judge.reason)?.[1] ?? "1");
      return `${failed === 1 ? "A step" : `${failed} steps`} failed`;
    }
    case "output.contains": {
      const text = typeof params.text === "string" ? params.text : undefined;
      if (text === undefined) return judge.passed ? "The answer mentions what it must" : "The answer does not mention what it must";
      return judge.passed ? `The answer mentions “${text}”` : `The answer does not mention “${text}”`;
    }
    case "workflow.node.completed": {
      const ids = Array.isArray(params.ids) ? params.ids.filter((id): id is string => typeof id === "string") : [];
      const names = ids.map((id) => { const node = graph?.nodes.find((item) => item.id === id); return node === undefined ? id : nodeName(node); });
      if (names.length === 0) return judge.passed ? "Every step named ran" : "Not every step named ran";
      return judge.passed ? `${names.join(", ")} ran` : `Not every one of ${names.join(", ")} ran`;
    }
    default:
      return judge.reason;
  }
}
