// Response synthesis with no key and no network: a function model stands in for a real one. It answers
// from the numbered context it is shown, so the citations it writes depend on how the documents were packed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { functionModel } from "@omega/core/testing";
import { RESPONSE_SYNTHESIS_PROMPTS } from "../../../../packages/core/dist/response-synthesis.js";
import { answer, corpus, main, summarize } from "./answer-from-retrieved-documents.js";

/** Answers from the numbered source that mentions refunds; summarizes and combines by counting what it saw. */
function standIn() {
  return functionModel({
    respond: (request) => {
      const prompt = String(request.messages[0]?.content);
      if (prompt.startsWith("The following are summaries")) return "Refunds, returns, card errors and shipping times.";
      if (prompt.startsWith("Write a concise summary")) return `${prompt.split("\n\n").length} page(s) summarized.`;
      const source = /\[(\d+)\] Refunds/.exec(prompt)?.[1];
      return source === undefined ? "I do not know." : `Refunds are issued within 14 days of the return [${source}].`;
    },
  });
}

const output = [
  "answer: Refunds are issued within 14 days of the return [1].",
  "sources: refunds (calls: 1)",
  "summary: Refunds, returns, card errors and shipping times. (calls: 3)",
];

if (process.argv.includes("--example")) {
  await main(standIn());
} else {
const { test } = await import("node:test");

test("retrieve, reorder and answer with citations mapped back to document ids", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const model = standIn();
  const { response, digest } = await main(model);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.deepEqual(response.sourceIds, ["refunds"]);
  assert.equal(response.unknownCitations, 0);
  assert.equal(digest.calls, 3);
  // The first call is the answer: the retrieved documents, numbered in the order they were packed.
  const prompt = String(model.requests[0]?.messages[0]?.content);
  assert.match(prompt, /^Context information is below/);
  assert.match(prompt, /\[1\] Refunds are issued/);
});

test("map_reduce summarizes packs of pages, then combines the summaries", async () => {
  const model = standIn();
  const digest = await summarize(model);
  const prompts = model.requests.map((request) => String(request.messages[0]?.content));
  assert.equal(prompts.length, 3);
  assert.ok(prompts.slice(0, 2).every((prompt) => prompt.startsWith("Write a concise summary")));
  assert.ok(prompts[2]!.startsWith(RESPONSE_SYNTHESIS_PROMPTS.combine.slice(0, 30)));
  // Every page went into exactly one map call.
  for (const doc of corpus) assert.equal(prompts.slice(0, 2).filter((prompt) => prompt.includes(doc.pageContent)).length, 1);
  assert.equal(digest.summary, "Refunds, returns, card errors and shipping times.");
});

test("an unknown citation is dropped and counted", async () => {
  const model = functionModel({ respond: () => "Within 14 days [1][9]." });
  const response = await answer(model, "refunds");
  assert.equal(response.answer, "Within 14 days [1].");
  assert.equal(response.unknownCitations, 1);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/answer-from-retrieved-documents.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});
}
