// `tools`: objects, names, "all", [] and no key each offer a different set; [] also refuses a call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./tools.ts";

test("each form of `tools` offers the model a different set, and `tools: []` refuses a call", async () => {
  const exchanges = [
    answer("a", "01"),
    answer("b", "02"),
    answer("c", "03"),
    callTools([{ id: "call_09", name: "lookup_order", arguments: { orderId: "A-1042" } }], "04"),
    answer("I cannot look orders up.", "05"),
    answer("e", "06")
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  // Next to other agents, each agent is also offered the ask tools (ask_agent, ask_agent_result).
  assert.deepEqual(requests.map((r) => r.view.tools), [
    ["lookup_order", "ask_agent", "ask_agent_result"], // tool objects, registered on the app for you
    ["cancel_order", "ask_agent", "ask_agent_result"], // a name of a tool the app already has
    ["cancel_order", "lookup_order", "ask_agent", "ask_agent_result"], // `tools: "all"`: every registered tool
    ["ask_agent", "ask_agent_result"], // `tools: []`: no registered tool
    ["ask_agent", "ask_agent_result"],
    ["ask_agent", "ask_agent_result"] // no `tools` key, in an app with more than one agent: no registered tool
  ]);
  const refused = result[3]!.toolResults[0]!;
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "tool 'lookup_order' is not permitted for agent 'none' (not in its runtime tool allowlist).");
});
