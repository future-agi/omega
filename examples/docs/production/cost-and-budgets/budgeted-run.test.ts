// The smallest cost example: each call is reserved and capped before it is sent, then settled at the
// usage the vendor reported, and the run's usage carries the priced total.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, runAgent } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./budgeted-run-output.ts";
import { main } from "./budgeted-run.ts";
import { MODEL, orderReplies } from "./replies.ts";

const LINES = [
  "reserved: output cap 372",
  "settled:  charged $0.000450",
  "reserved: output cap 283",
  "settled:  charged $0.000450",
  'usage: {"inputTokens":100,"outputTokens":20,"totalTokens":120,"costUsd":0.0009}'
];

test("each call goes out with the output cap its reservation allowed, and usage is priced", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: orderReplies() }, main);

  assert.equal(result.content, "Order A-1042 has shipped and arrives on 2 October.");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
  assert.deepEqual(
    requests.map((request) => request.body.max_output_tokens),
    [372, 283],
    "the reserved cap is the max_output_tokens each request carries"
  );
  assert.deepEqual(result.usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.0009 });
});

test("without a budget nothing is reserved, no cap is sent and usage has no cost", async () => {
  const trace = new InMemoryTraceSink();
  const { result, requests } = await withReplay({ exchanges: orderReplies() }, () =>
    runAgent(
      { name: "Order support", instructions: "Call lookup_order, then answer in one sentence.", model: MODEL, tools: [] },
      "Where is order A-1042?",
      { trace }
    ).catch((error: unknown) => error)
  );
  // The fixture calls lookup_order, which this agent does not have: the run still makes both calls.
  assert.equal(requests.length, 2);
  assert.equal(requests.some((request) => "max_output_tokens" in request.body), false);
  assert.equal(trace.events.some((event) => event.kind.startsWith("model.spend_budget.")), false);
  assert.equal((result as { usage?: { costUsd?: number } }).usage?.costUsd, undefined);
});

test("the output script prints the example's lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), LINES);
});
