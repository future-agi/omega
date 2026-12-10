// A streaming query engine with no key and no network: a function model that streams stands in for a real one.
// It answers from the numbered context it is shown, so the citation it writes depends on the sources that survived.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { functionModel } from "@omega/core/testing";
import { buildEngine, buildTool, corpus, main } from "./query-engine.js";

/** Answers from the numbered source that mentions refunds. */
function standIn() {
  return functionModel({
    stream: true,
    respond: (request) => {
      const prompt = String(request.messages[0]?.content);
      const source = /\[(\d+)\] Refunds/.exec(prompt)?.[1];
      return source === undefined ? "I do not know." : `Refunds are issued within 14 days of the return [${source}].`;
    },
  });
}

const output = [
  "sources: refunds",
  "streamed: 10 text events",
  "answer: Refunds are issued within 14 days of the return [1].",
  "cited: refunds (calls: 1)",
];

if (process.argv.includes("--example")) {
  await main(standIn());
} else {
const { test } = await import("node:test");

test("the weak sources are dropped and the answer streams with its citation", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const model = standIn();
  const { response, text, pieces } = await main(model);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.equal(text, "Refunds are issued within 14 days of the return [1].");
  assert.equal(pieces, 10);
  assert.deepEqual(response.sources.map((source) => source.id), ["refunds"]);
  assert.deepEqual(response.sourceIds, ["refunds"]);
  // Only the surviving source reached the model, numbered from 1.
  const prompt = String(model.requests[0]?.messages[0]?.content);
  assert.match(prompt, /\[1\] Refunds are issued/);
  assert.doesNotMatch(prompt, /Orders ship/);
});

test("retrieve returns the post-processed sources without a model call", async () => {
  const model = standIn();
  const sources = await buildEngine(model).retrieve("How long do refunds take after a return?");
  assert.deepEqual(sources.map((source) => source.id), ["refunds"]);
  assert.equal(sources[0]?.score, 0.375);
  assert.equal(model.calls, 0);
  assert.equal(corpus.length, 4);
});

test("the tool is read-only and returns the answer with its source ids", async () => {
  const tool = buildTool(standIn());
  assert.equal(tool.name, "ask_help_centre");
  assert.equal(tool.annotations?.readOnly, true);
  const result = await tool.execute({ question: "How long do refunds take after a return?" }, {} as never);
  assert.deepEqual(result, { answer: "Refunds are issued within 14 days of the return [1].", sourceIds: ["refunds"] });
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/query-engine.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});
}
