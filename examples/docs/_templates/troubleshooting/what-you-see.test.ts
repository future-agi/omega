// Template: the test beside a "What you see" script pins the start of the message the page quotes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./what-you-see.ts";

test("the 401 message names the provider and the key variable", async () => {
  const message = await main();
  assert.equal(message, "No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.");
});
