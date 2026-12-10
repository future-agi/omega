// Query engine routing with no key and no network: a function model stands in for the routing,
// answering and combining model, and tells the three kinds of request apart by their prompt.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { RouterQueryEngineError, createRouterQueryEngine } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createEngines, main, routeToOne, routeToSeveral } from "./router-query-engine.js";

const text = (request: { messages: readonly { content: unknown }[] }) =>
  request.messages.map((message) => String(message.content)).join("\n");

/** Selects by question, answers from the documents it is shown, and combines answers when asked to. */
function scripted(pick: (question: string) => string[] = (question) => [
  ...(/rotate/.test(question) ? ["guides"] : []),
  ...(/refund|charged/.test(question) ? ["billing"] : []),
]) {
  return functionModel({
    id: "scripted-router",
    respond: (request) => {
      const prompt = text(request);
      if (prompt.includes("You route a search query")) {
        const question = String(request.messages.at(-1)!.content);
        return JSON.stringify({ routes: pick(question).map((name) => ({ name, reason: `${name} fits` })) });
      }
      if (prompt.includes("Answers from several sources")) {
        return "Rotate the key under Settings, then Keys [1]. A refund is paid within 14 days [2].";
      }
      if (prompt.includes("Rotate an API key")) return "Rotate the key under Settings, then Keys. [1]";
      return "A refund is paid within 14 days. [1]";
    },
  });
}

if (process.argv.includes("--example")) {
  await main(scripted());
} else {
const { test } = await import("node:test");

const output = [
  "one: guides -> Rotate the key under Settings, then Keys. [1]",
  "several: guides, billing -> Rotate the key under Settings, then Keys [1]. A refund is paid within 14 days [2].",
];

test("each question goes to the engine, or engines, the model chooses", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main(scripted());
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), output);
});

test("the documented test-side command prints only the same output", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // The child is an example command, not a test-runner worker.
  const stdout = execFileSync(process.execPath, [
    "--import", "tsx", "--import", "./examples/docs/_shared/preload.ts",
    "examples/docs/how-to/retrieval/router-query-engine.test.ts", "--example",
  ], { encoding: "utf8", env });
  assert.equal(stdout.trim(), output.join("\n"));
});

test("one selection makes one routing call and one answer call, and keeps the engine's citations", async () => {
  const model = scripted();
  const result = await routeToOne(model).query("How do I refund a double charge?");
  assert.equal(model.requests.length, 2);
  assert.match(text(model.requests[0]!), /- billing: Billing: invoices/);
  assert.match(text(model.requests[0]!), /- guides: Setup guides/);
  assert.deepEqual(result.metadata, { selected: [{ name: "billing", reason: "billing fits" }], fallback: false });
  assert.deepEqual(result.sourceIds, ["refunds"]);
  assert.equal(result.calls, 1); // the routing call is not counted
});

test("several selections are answered concurrently and combined in one synthesis", async () => {
  const model = scripted();
  const result = await routeToSeveral(model).query("How do I rotate my API key, and when are refunds for a double charge issued?");
  assert.equal(model.requests.length, 4); // route, two answers, one synthesis
  const synthesis = text(model.requests[3]!);
  assert.match(synthesis, /Answer from source "guides": Rotate the key under Settings, then Keys\./);
  assert.match(synthesis, /Answer from source "billing": A refund is paid within 14 days\./);
  assert.doesNotMatch(synthesis, /Keys\. \[1\]/); // the engines' own [n] are removed
  // [1] is metadata.selected[0], not sources[0].
  assert.deepEqual(result.sourceIds, ["rotate-key", "refunds"]);
  assert.deepEqual(result.citedDocuments, [1, 2]);
  assert.equal(result.calls, 3);
});

test("a question no engine matches uses the fallback, or rejects without one", async () => {
  const model = scripted(() => []);
  const fallback = await routeToOne(model).query("What's the weather like?");
  assert.deepEqual(fallback.metadata, { selected: [{ name: "guides" }], fallback: true });
  const strict = createRouterQueryEngine({ engines: createEngines(model), model });
  await assert.rejects(strict.query("What's the weather like?"), (error: unknown) =>
    error instanceof RouterQueryEngineError && error.code === "no_route" && !error.message.includes("weather"));
});
}
