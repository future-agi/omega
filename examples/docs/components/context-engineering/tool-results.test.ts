// projectResultForModel's effect: the model sees the projection; result.toolResults keeps the rest.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./tool-results.ts";

test("the model is sent the projection, the run keeps the full result", async () => {
  const model = "openai:gpt-4o-mini";
  const exchanges = [
    replyExchange(model, {
      id: "01",
      toolCalls: [{ id: "call_01", name: "find_flights", arguments: { from: "OPO", to: "LIS" } }]
    }),
    replyExchange(model, { id: "02", text: "TP123 at 07:40 and TP125 at 12:15." })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.deepEqual(requests[1]!.view.toolResults, [{ callId: "call_01", output: '["TP123 07:40","TP125 12:15"]' }]);
  const full = result.toolResults[0]!.content as { flights: { aircraft: string }[] };
  assert.equal(full.flights[0]!.aircraft, "A321neo");
});
