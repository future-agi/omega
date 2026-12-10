// The upgrade pair for the change to an agent with no `tools` key in an app with more than one
// agent: it is offered no registered tools. before.ts relies on the old default and its agent is
// offered nothing; after.ts sets `tools: "all"` and the agent is offered the app's tool again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

const MODEL = "openai:gpt-4o-mini";

test("before.ts: next to another agent, an agent with no tools key is offered no registered tool", async () => {
  const exchanges = [replyExchange(MODEL, { id: "01", text: "I cannot refund that." })];
  const { result, requests } = await withReplay({ exchanges }, before);
  assert.deepEqual(requests[0]!.view.tools, ["ask_agent", "ask_agent_result"]); // only the ask tools of an app with other agents
  assert.deepEqual(result.toolResults, []);
});

test("after.ts: with tools: \"all\" the agent is offered the app's tool and calls it", async () => {
  const exchanges = [
    replyExchange(MODEL, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "issue_refund", arguments: { orderId: "A-1" } }]
    }),
    replyExchange(MODEL, { id: "02", text: "Order A-1 is refunded." })
  ];
  const { result, requests } = await withReplay({ exchanges }, after);
  assert.deepEqual(requests[0]!.view.tools, ["issue_refund", "ask_agent", "ask_agent_result"]);
  const calls = result.toolResults.map((item) => [item.name, item.ok]);
  assert.deepEqual(calls, [["issue_refund", true]]);
  assert.equal(result.content, "Order A-1 is refunded.");
});
