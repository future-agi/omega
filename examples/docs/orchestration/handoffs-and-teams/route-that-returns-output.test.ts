// Pins the lines the Handoffs and teams page's "Routes that return" output block shows, and what the
// lead is sent on the way back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main, RECORDED } from "./route-that-returns-output.ts";
import { main as example } from "./route-that-returns.ts";

test("the output script prints what the page shows", async () => {
  assert.deepEqual(await main(), [
    "maxHandoffs 2",
    "  ran: lead -> research -> lead",
    "  answer: Yes, the Pro plan includes SSO.",
    "maxHandoffs 1",
    "  ran: lead -> research",
    "  answer: Yes: SSO is part of the Pro plan.",
    '  handoffReturn: {"toAgentId":"lead","reason":"maxHandoffs reached"}'
  ]);
});

test("the lead runs again with its own instructions and only the request and the answer", async () => {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, () => example(2));
  assert.equal(result.agentId, "lead");
  assert.equal(requests.length, 3);
  const back = requests[2]!.view;
  assert.equal(back.system, "Ask research for the facts, then answer the customer.");
  assert.deepEqual(back.messages.filter((message) => message.role !== "system").map((message) => message.role), ["user", "assistant", "user"]);
});
