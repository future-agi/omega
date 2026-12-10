// Template: the test beside a snippet. It runs main() against recorded vendor responses (no key, no
// network) and asserts two things: what the run produced, and what the model was shown.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "../../_shared/replay-fetch.ts";
import { main } from "./smallest-example.ts";

test("the agent calls add, then answers from the tool's result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay("openai/tool-call", main);

  assert.equal(result.content, "27 + 15 = 42.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["27 + 15 = 42."]]);
  assert.deepEqual(requests[0]!.view.tools, ["add"]);
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.output), ['{"sum":42}']);
});
