// Pins what the "Check that it works" command prints, line for line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER, PNG, main } from "./check.ts";

test("the check prints the answer, then the two input items OpenAI received", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await main();
  assert.equal(result.content, ANSWER);
  const dataUrl = `data:image/png;base64,${PNG}`;
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    [`answer: ${ANSWER}`],
    ["input sent to api.openai.com:"],
    ["  input_text   What is the total on this receipt?"],
    [`  input_image  ${dataUrl.slice(0, 40)}... (${dataUrl.length} characters)`]
  ]);
});
