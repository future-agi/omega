// Cap spend, live: the page's cap on a real, priced model. Gemini 3.5 Flash on Vertex AI has a
// built-in price, so the cap needs no price table. A 1-cent cap lets the run through and reports
// what it spent; a cap smaller than one call is refused before anything is sent (and billed).
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/models/hm1/cap-spend/cap-spend.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaSpendBudgetExceededError, runAgent, tool } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../../_shared/live-model.ts";

const live = process.env.OMEGA_DOCS_LIVE_OLLAMA ? { skip: "a spend cap needs a priced model: run on Vertex AI, not Ollama" } : liveModel();

function orderSupport(model: string) {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  return { name: "Order support", instructions: "Call lookup_order, then answer in one sentence.", model, tools: [lookupOrder] };
}

test("under a 1-cent cap the run answers and reports what it spent", { skip: live.skip }, async () => {
  const result = await runAgent(orderSupport(live.id!), "Where is order A-1042?", {
    providers: [live.provider!],
    spendBudget: { maxRunUsd: 0.01 }
  });
  liveLog(`model: ${live.label}`);
  liveLog(`answer: ${liveText(result.content)}`);
  liveLog(`spent: $${result.usage?.costUsd?.toFixed(6)}`);
  assert.match(liveText(result.content), /shipped/i);
  assert.ok((result.usage?.costUsd ?? 0) > 0 && (result.usage?.costUsd ?? 1) < 0.01);
});

test("a cap smaller than one call is refused before the call is sent", { skip: live.skip }, async () => {
  await assert.rejects(
    runAgent(orderSupport(live.id!), "Where is order A-1042?", { providers: [live.provider!], spendBudget: { maxRunUsd: 0.000001 } }),
    (error: Error) => {
      assert.ok(error instanceof OmegaSpendBudgetExceededError);
      liveLog(`refused (${error.dimension}): ${error.message}`);
      return true;
    }
  );
});
