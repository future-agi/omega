// The agents page, live: the smallest example's agent, run on a real model instead of recorded
// replies. It checks what the page promises: the model calls lookup_order, the tool runs in this
// process, and the answer is built from the tool's result.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/agents/agents.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, runAgent, tool } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

test("a real model calls the tool, and answers from its result", { skip: live.skip }, async () => {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped", eta: "2 October" })
  });
  const support = agent({
    name: "Order support",
    instructions: "Answer questions about orders. Call lookup_order before you answer.",
    model: live.id!,
    tools: [lookupOrder]
  });

  const result = await runAgent(support, "Where is order A-1042?", { providers: [live.provider!] });

  liveLog(`model: ${live.label}`);
  liveLog(`tool calls: ${result.toolResults.map((r) => `${r.name} ok=${r.ok}`).join(", ")}`);
  liveLog(`answer: ${result.content}`);
  assert.deepEqual(result.toolResults.map((r) => [r.name, r.ok]), [["lookup_order", true]]);
  assert.match(liveText(result.content), /shipped/i);
  assert.match(liveText(result.content), /2 October|October 2/i);
});
