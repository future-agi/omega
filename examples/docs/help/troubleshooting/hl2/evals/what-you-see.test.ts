// Pins the model-grading failure the Evals and releases troubleshooting page quotes: one refused judge
// call rejects the whole evaluation, and no row scores come back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./what-you-see.ts";

test("a judge model that refuses the key rejects runModelGradedEval with the plain key message", async () => {
  const printed = await main();
  assert.ok(printed.startsWith('Error: No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.'), printed);
  assert.ok(!printed.startsWith("passRate"), "no result is returned");
});
