// runAgent with no providers: it builds the OpenAI provider from the model string, runs the tool
// loop once and returns the RunOutput.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./hello-no-key.ts";
import { main } from "./run-agent.ts";

test("runAgent runs one agent once and returns its answer, tool results and usage", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(requests[0]!.url, "https://api.openai.com/v1/responses");
  assert.equal(result.content, "In Lisbon today it is sunny and 24 degrees.");
  assert.deepEqual(result.toolResults.map((r) => [r.name, r.ok]), [["get_weather", true]]);
  assert.equal(result.usage?.totalTokens, 120);
  assert.match(result.traceId, /^trace_/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [result.content]);
});
