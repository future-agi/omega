// Read token usage, live: two runs of the page's support agent on a real, priced model, each run's
// usage read from the result and added up with addUsage(). Gemini 3.5 Flash on Vertex AI has a
// built-in price, so costUsd is filled with no price table.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/agents/ha/read-token-usage.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool, type ModelUsage } from "@omega/core";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { addUsage } from "./read-token-usage.ts";

const live = process.env.OMEGA_DOCS_LIVE_OLLAMA ? { skip: "costUsd needs a priced model: run on Vertex AI" } : liveModel();

test("each run reports its tokens and cost, and addUsage() sums them", { skip: live.skip }, async () => {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const support = { name: "Support", instructions: "Answer in one sentence. Use lookup_order for order questions.", model: live.id!, tools: [lookupOrder] };
  let total: ModelUsage = {};
  const runs: ModelUsage[] = [];
  liveLog(`model: ${live.label}`);
  for (const question of ["Where is order A-1042?", "How long do refunds take?"]) {
    const result = await runAgent(support, question, { providers: [live.provider!], spendBudget: { maxRunUsd: 0.05 } });
    liveLog(`${question} ${JSON.stringify(result.usage)}`);
    runs.push(result.usage ?? {});
    total = addUsage(total, result.usage);
  }
  liveLog(`total: ${JSON.stringify(total)}`);
  for (const usage of runs) assert.ok((usage.inputTokens ?? 0) > 0 && (usage.costUsd ?? 0) > 0);
  assert.equal(total.inputTokens, (runs[0]!.inputTokens ?? 0) + (runs[1]!.inputTokens ?? 0));
  assert.ok(Math.abs((total.costUsd ?? 0) - ((runs[0]!.costUsd ?? 0) + (runs[1]!.costUsd ?? 0))) < 1e-12);
});
