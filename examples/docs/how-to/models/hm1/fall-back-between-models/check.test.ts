// Pins what the "Check that it works" command prints, line for line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER, main } from "./check.ts";

test("the check prints the answer, the route that gave it, the failure it fell back from, and the hosts", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.result.content, ANSWER);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    [`answer: ${ANSWER}`],
    ["answered by: anthropic:claude-sonnet-4-6 (route 2 of 2)"],
    ['fell back from: openai:gpt-4o-mini: Model provider openai:gpt-4o-mini failed: 503 {"error":{"message":"Service unavailable."}}'],
    ["requests: api.openai.com, api.anthropic.com"]
  ]);
});
