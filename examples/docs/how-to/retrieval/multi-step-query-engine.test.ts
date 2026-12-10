// The multi-step query engine with no key and no network: a function model stands in for a real one. It writes
// the next sub-question from the earlier answers, answers each from the one page it is shown, and combines them.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { functionModel } from "@omega/core/testing";
import { createEngine, main } from "./multi-step-query-engine.js";

const STEPS = [
  "Which team owns the billing service?",
  "Who leads the payments team?",
  "Where is Priya Raman based?",
];

/** Writes the next step from the count of earlier answers, answers from the page it is shown, and combines. */
function standIn(steps: readonly string[] = STEPS) {
  return functionModel({
    respond: (request) => {
      const prompt = String(request.messages[0]?.content);
      if (prompt.startsWith("Answer a complex question one step at a time")) {
        const done = (prompt.match(/^Answer: /gm) ?? []).length;
        const next = steps[done];
        return next === undefined ? JSON.stringify({ done: true }) : JSON.stringify({ question: next });
      }
      if (prompt.startsWith("Answers to the steps")) return "Priya Raman leads the payments team, which owns billing [1][2], and is based in Lisbon [3].";
      const page = /\[1\] ([^\n]*)/.exec(prompt)?.[1];
      return page === undefined ? "I do not know." : `${page} [1]`;
    },
  });
}

const output = [
  "step 1: Which team owns the billing service? -> The payments team owns the billing service. [1]",
  "step 2: Who leads the payments team? -> Priya Raman leads the payments team. [1]",
  "step 3: Where is Priya Raman based? -> Priya Raman is based in Lisbon. [1]",
  "answer: Priya Raman leads the payments team, which owns billing [1][2], and is based in Lisbon [3].",
  "sources: wiki-billing-owner, wiki-payments-lead, wiki-priya-base (stop: answered, calls: 8)",
];

if (process.argv.includes("--example")) {
  await main(standIn());
} else {
const { test } = await import("node:test");

test("each step is written from the earlier answers and the final citations reach the documents", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const model = standIn();
  const result = await main(model);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.deepEqual(result.citedSteps, [1, 2, 3]);
  assert.equal(result.stopReason, "answered");
  // Four step calls, three step answers and one final call.
  const prompts = model.requests.map((request) => String(request.messages[0]?.content));
  assert.equal(prompts.length, 8);
  assert.match(prompts[0]!, /Documents: An internal wiki about teams, owners and people\./);
  assert.match(prompts[2]!, /Question: Which team owns the billing service\?\nAnswer: The payments team owns the billing service\./);
});

test("the step model asking a sub-question twice ends the loop without answering it again", async () => {
  const result = await createEngine(standIn([STEPS[0]!, STEPS[0]!])).ask("Who runs billing?");
  assert.equal(result.stopReason, "repeated");
  assert.equal(result.steps.length, 1);
});

test("a reply that is not a JSON step is a typed error without the question in its message", async () => {
  const model = functionModel({ respond: () => "Sure! Next, ask about the team." });
  await assert.rejects(createEngine(model).ask("Secret question about account 4111?"), (error: unknown) => {
    assert.ok(error instanceof Error && "code" in error);
    assert.equal(error.code, "invalid_step");
    assert.doesNotMatch(error.message, /4111/);
    return true;
  });
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/multi-step-query-engine.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});
}
