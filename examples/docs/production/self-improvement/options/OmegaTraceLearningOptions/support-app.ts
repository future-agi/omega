// OmegaTraceLearningOptions examples: an app whose knowledge base fails on every question, and the
// trace ids of three runs. The learning options below read these traces after the fact.
import { InMemoryTraceSink, createOmega, createProviderFromModel, tool } from "@omega/core";

export async function supportApp() {
  const searchKb = tool({
    name: "search_kb",
    description: "Look up a help-center article by topic.",
    inputSchema: { topic: "string" },
    execute: () => {
      throw new Error("knowledge base timed out");
    }
  });
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    tools: [searchKb, lookupOrder],
    trace: new InMemoryTraceSink(), // (1)
    agents: [
      {
        id: "support-bot",
        name: "Support bot",
        instructions: "Check the knowledge base and the order, then answer.",
        model: "openai:gpt-4o-mini",
        tools: ["search_kb", "lookup_order"]
      },
      {
        id: "billing-bot",
        name: "Billing bot",
        instructions: "Answer billing questions.",
        model: "openai:gpt-4o-mini",
        learning: { mode: "off" } // (2)
      }
    ],
    defaultAgent: "support-bot"
  });
  const traceIds: string[] = [];
  for (const orderId of ["A-1042", "A-1043", "A-1044"]) {
    const result = await app.run(`Has order ${orderId} shipped?`);
    traceIds.push(result.traceId);
  }
  return { app, traceIds };
}

export async function main() {
  return supportApp();
}

if (process.argv[1] === import.meta.filename) await main();
