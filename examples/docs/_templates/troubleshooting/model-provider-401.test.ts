// Template: a troubleshooting test pins the exact error text the page quotes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "../../_shared/replay-fetch.ts";
import { main } from "./model-provider-401.ts";

test("a rejected key fails the run with a plain 401 message, and the check recognises it", async (t) => {
  const hint = t.mock.method(console, "error", () => {});
  await assert.rejects(withReplay("openai/unauthorized", main), {
    status: 401,
    message: "No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key."
  });
  assert.deepEqual(hint.mock.calls.map((call) => call.arguments), [
    ["OpenAI rejected the API key. Check that OPENAI_API_KEY is set and current."]
  ]);
});
