// The self-correcting query engine with no key and no network: a function model plays the answerer, the judge and
// the rewriter. Its first answer claims a 30-day refund window that no page states, so the check fails and the
// engine retries with a rewritten search query.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createBM25Retriever, createQueryEngine, createSelfCorrectingQueryEngine } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { help, main } from "./self-correcting-query-engine.js";

const QUESTION = "What is the refund window?";
const REWRITE = "refunds issued";

/** Answers wrongly to the original question and rightly to the rewrite; judges a claim by whether a page holds it. */
function standIn() {
  return functionModel({
    respond: (request) => {
      const prompt = String(request.messages[0]?.content);
      if (prompt.startsWith("Break the answer into short")) {
        const answer = prompt.slice(prompt.indexOf("Answer:\n") + 8).replace(/\s*\[\d+\]/gu, "");
        const claims = answer.split(".").map((part) => part.trim()).filter((part) => part !== "").map((part) => `${part}.`);
        return JSON.stringify({ claims });
      }
      if (prompt.startsWith("For each numbered claim")) {
        const claims = prompt.slice(prompt.indexOf("Claims:\n") + 8, prompt.indexOf("\n\nContexts:\n")).split("\n");
        const contexts = prompt.slice(prompt.indexOf("Contexts:\n") + 10).split("\n");
        const verdicts = claims.map((line, claim) => {
          const at = contexts.findIndex((context) => context.includes(line.replace(/^\[\d+\] /u, "")));
          return { claim, supported: at >= 0, context: at >= 0 ? at : null };
        });
        return JSON.stringify({ verdicts });
      }
      if (prompt.startsWith("A search query was answered")) return REWRITE;
      return prompt.includes(`Query: ${QUESTION}`) ? "Refunds are issued within 30 days [1]." : "Refunds are issued within 14 days [1].";
    },
  });
}

const output = [
  "attempt 1: What is the refund window? -> fail (unsupported_claims)",
  "attempt 2: refunds issued -> pass",
  "answer: Refunds are issued within 14 days [1].",
  "pass: true (calls: 7)",
];

if (process.argv.includes("--example")) {
  await main(standIn());
} else {
const { test } = await import("node:test");

test("a failed check retries with a rewritten query and the second answer passes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const model = standIn();
  const result = await main(model);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
  assert.equal(result.pass, true);
  assert.deepEqual(result.sourceIds, ["help-refunds"]);
  const prompts = model.requests.map((request) => String(request.messages[0]?.content));
  const rewrite = prompts.find((prompt) => prompt.startsWith("A search query was answered"));
  assert.ok(rewrite?.includes(QUESTION));
  assert.match(rewrite ?? "", /Refunds are issued within 30 days\./);
});

test("an answer that never passes comes back with pass false and one record per answer", async () => {
  const engine = createSelfCorrectingQueryEngine({
    engine: createQueryEngine({ retriever: createBM25Retriever(help, { k: 2 }), model: standIn() }),
    model: standIn(),
    evaluate: async () => ({ pass: false, feedback: "Still wrong." }),
    maxRetries: 1,
  });
  const result = await engine.query(QUESTION);
  assert.equal(result.pass, false);
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(result.attempts.map((attempt) => attempt.feedbackCode), ["rejected", "rejected"]);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/self-correcting-query-engine.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});
}
