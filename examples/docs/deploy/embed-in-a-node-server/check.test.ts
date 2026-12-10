// Pins what the "Check that it works" command prints, so the page's output block and this test fail
// together when the server's answers change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REPLY, main } from "./check.ts";

test("the check prints one answered request and two refused ones", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  const expected = [
    `200 ${JSON.stringify({ reply: REPLY, usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } })}`,
    `400 ${JSON.stringify({ error: 'Send a JSON body such as {"message": "..."}.' })}`,
    `400 ${JSON.stringify({ error: "The body is not JSON." })}`
  ];
  assert.deepEqual(lines, expected);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), expected.map((line) => [line]));
});
