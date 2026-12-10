// The ported calculator: the model calls add, the runtime runs it and sends back 7, the model answers,
// and the trace counts the two model calls the graph's llmCalls reducer counted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./calculator-output.ts";
import { main } from "./calculator.ts";
import { CALCULATOR, SUM_ANSWER } from "./replies.ts";

test("add runs once with the model's arguments, and the answer comes from its result", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: CALCULATOR }, main);
  assert.equal(result.result.content, SUM_ANSWER);
  assert.deepEqual(result.result.toolResults.map((call) => [call.name, call.ok, call.content]), [["add", true, 7]]);
  assert.equal(result.llmCalls, 2);
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.view.toolResults[0]!.output, "7");
  assert.equal(
    requests[0]!.view.system,
    "You are a helpful assistant tasked with performing arithmetic on a set of inputs."
  );
});

test("the output script prints the tool call, the answer and the model-call count", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["[tool] add: 7"],
    [`[answer] ${SUM_ANSWER}`],
    ["llmCalls: 2"]
  ]);
});
