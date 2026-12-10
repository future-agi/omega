// Before (OpenAI Agents SDK for TypeScript): needsApproval, then the run's interruptions approved
// or rejected with a message and the run resumed from its state, for "Human in the loop" on
// docs/public-docs/get-started/migrate/from-openai-agents-sdk.md. Written for that page, not
// copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against the SDK's docs sources:
// https://github.com/openai/openai-agents-js/blob/main/docs/src/content/docs/guides/human-in-the-loop.mdx
// and https://github.com/openai/openai-agents-js/blob/main/examples/docs/human-in-the-loop/index.ts

import { Agent, run, tool } from "@openai/agents";
import { z } from "zod";

const cancelOrder = tool({
  name: "cancel_order",
  description: "Cancel an order by its id.",
  parameters: z.object({ orderId: z.string(), amountUsd: z.number() }),
  needsApproval: true,
  execute: async ({ orderId }) => ({ orderId, cancelled: true })
});

export async function main() {
  const agent = new Agent({
    name: "Order desk",
    instructions: "Cancel the orders you are asked to, then report what happened.",
    model: "gpt-4o-mini",
    tools: [cancelOrder]
  });

  let result = await run(agent, "Cancel order A-1 (20 USD) and order B-2 (400 USD).");
  while (result.interruptions.length > 0) {
    for (const interruption of result.interruptions) {
      const { amountUsd } = JSON.parse(interruption.arguments ?? "{}");
      if (amountUsd <= 50) result.state.approve(interruption);
      else result.state.reject(interruption, { message: "Orders over 50 USD need a manager." });
    }
    result = await run(agent, result.state);
  }
  console.log(result.finalOutput);
  return result;
}
