// runAgent against recorded OpenAI responses: no key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "../../_shared/replay-fetch.ts";
import { main } from "./run-agent.ts";

test("runAgent builds the provider from the model string, calls the tool, then answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay("openai/tool-call", main);

  assert.equal(result.content, "27 + 15 = 42.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["27 + 15 = 42."]]);
  assert.equal(requests[0]!.url, "https://api.openai.com/v1/responses");
  assert.deepEqual(requests[0]!.view.tools, ["add"]);
  assert.deepEqual(requests[1]!.view.toolResults.map((r) => r.output), ['{"sum":42}']);
});
