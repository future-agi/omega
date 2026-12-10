// The remote agent as a tool: the model is offered ask_fx_desk, the tool calls the peer over A2A,
// and the model answers from the quote the peer returned.
import assert from "node:assert/strict";
import { test } from "node:test";
import { askFxDesk, createFxDesk, main } from "./as-a-tool.ts";
import { main as output } from "./as-a-tool-output.ts";
import { ASK_FX_DESK } from "./replies.ts";

test("the agent delegates the conversion and answers from the reply", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, peer } = await output();
  assert.equal(String(log.mock.calls[0]!.arguments[0]), "250 US dollars is 230.00 euros at today's rate of 0.92.");
  assert.deepEqual(requests[0]!.view.tools, ["ask_fx_desk"]);
  assert.match(requests[1]!.view.toolResults[0]!.output, /250 USD = 230\.00 EUR at 0\.92/);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["ask_fx_desk", true]]);
  assert.equal(peer.rpc()[0]!.params.message.parts[0].text, "250 USD to EUR");
  assert.equal(ASK_FX_DESK.length, 2);
  assert.equal(typeof askFxDesk, "function");
  assert.equal(typeof createFxDesk, "function");
  assert.equal(typeof main, "function");
});
