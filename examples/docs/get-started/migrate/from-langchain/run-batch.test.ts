// "Migrate from LangChain": runBatch, the port of .batch(inputs, { maxConcurrency }, { returnExceptions }). The example runs when it
// is imported, so the test imports it inside a routed replay: every prompt is answered from what the model was shown, in the
// vendor's wire format, and the slots come back in input order whatever order the replies arrive in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";

const PROMPTS = [
  "Explain why parrots talk in one sentence.",
  "Explain how airplanes fly in one sentence.",
  "Explain why the sky is blue in one sentence."
];

test("runBatch sends one run per topic and prints each answer in input order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(
    "openai:gpt-4o-mini",
    (view) => ({ text: `Answer to: ${lastUserText(view)}` }),
    () => import("./run-batch.ts")
  );
  assert.deepEqual(requests.map((request) => lastUserText(request.view)).sort(), [...PROMPTS].sort());
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), PROMPTS.map((prompt) => `Answer to: ${prompt}`));
});
