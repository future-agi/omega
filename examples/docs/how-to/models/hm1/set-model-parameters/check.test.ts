// Pins what the "Check that it works" command prints, line for line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER, main } from "./check.ts";

test("the check prints the answer and the parameters the OpenAI request carried", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await main();
  assert.equal(result.content, ANSWER);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    [`answer: ${ANSWER}`],
    ["sent to api.openai.com: temperature 0.2, max_output_tokens 300"]
  ]);
});
