// The sub-question engine with no key and no network: a function model stands in for a real one. It plans two
// sub-questions, answers each from the numbered source it is shown, and combines the two answers with citations.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { functionModel } from "@omega/core/testing";
import { SubQuestionEngineError } from "@omega/core";
import { createEngine, main } from "./sub-question-engine.js";

const PLAN = JSON.stringify([
  { source: "report-2025", question: "What was Q3 revenue in 2025?" },
  { source: "guidance-2024", question: "What was the guidance for Q3 revenue in 2025?" },
]);

/** Plans, answers a sub-question from the dollar figure it was shown, and combines the two sub-answers. */
function standIn(plan = PLAN) {
  return functionModel({
    respond: (request) => {
      const prompt = String(request.messages[0]?.content);
      if (prompt.startsWith("Split the question")) return plan;
      if (prompt.startsWith("Answers to sub-questions")) return "Q3 revenue was 12.4 million dollars [1], above the 11 million guidance [2].";
      const figure = /\[1\] [^\n]*? (\d+(?:\.\d+)? million)/.exec(prompt)?.[1];
      return figure === undefined ? "I do not know." : `${figure} dollars [1].`;
    },
  });
}

const output = [
  "report-2025: What was Q3 revenue in 2025? -> 12.4 million dollars [1].",
  "guidance-2024: What was the guidance for Q3 revenue in 2025? -> 11 million dollars [1].",
  "answer: Q3 revenue was 12.4 million dollars [1], above the 11 million guidance [2].",
  "sources: report-q3-revenue, guidance-q3-revenue (calls: 4)",
];

if (process.argv.includes("--example")) {
  await main(standIn());
} else {
const { test } = await import("node:test");

test("plan per source, answer each with citations, and carry the final citations to document ids", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const model = standIn();
  const result = await main(model);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.deepEqual(result.citedSubQuestions, [1, 2]);
  assert.deepEqual(result.dropped, { unknownSource: 0, duplicate: 0, overLimit: 0 });
  // One planning call, one call per sub-question and one final call.
  const prompts = model.requests.map((request) => String(request.messages[0]?.content));
  assert.equal(prompts.length, 4);
  assert.match(prompts[0]!, /- "report-2025": The 2025 annual report: results/);
  assert.match(prompts[3]!, /\[2\] Sub-question \(source "guidance-2024"\)/);
});

test("a sub-question for an unknown source is dropped and counted", async () => {
  const plan = JSON.stringify([
    { source: "press", question: "What did the press say?" },
    { source: "report-2025", question: "What was Q3 revenue in 2025?" },
  ]);
  const result = await createEngine(standIn(plan)).ask("How did Q3 go?");
  assert.equal(result.subQuestions.length, 1);
  assert.equal(result.dropped.unknownSource, 1);
});

test("a reply that is not a JSON plan is a typed error without the question in its message", async () => {
  const model = functionModel({ respond: () => "Sure! Here are some sub-questions." });
  await assert.rejects(createEngine(model).ask("Secret question about account 4111?"), (error: unknown) => {
    assert.ok(error instanceof SubQuestionEngineError);
    assert.equal(error.code, "invalid_plan");
    assert.doesNotMatch(error.message, /4111/);
    return true;
  });
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/sub-question-engine.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});
}
