// LearningPolicy examples: run a support agent whose knowledge base fails and whose order lookup
// works, under one learning policy, and report the learning items and the memory records it left.
import {
  InMemoryLearningStore,
  InMemoryMemoryStore,
  runAgent,
  tool,
  type AgentSpec,
  type LearningPolicy
} from "@omega/core";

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

export async function runWithPolicy(learning?: LearningPolicy) {
  const spec: AgentSpec = {
    id: "support-bot",
    name: "Support bot",
    instructions: "Check the knowledge base and the order, then answer.",
    model: "openai:gpt-4o-mini",
    tools: ["search_kb", "lookup_order"],
    ...(learning !== undefined ? { learning } : {}) // (1)
  };
  const memory = new InMemoryMemoryStore();
  const store = new InMemoryLearningStore();
  const question = "Has order A-1042 shipped?";
  const result = await runAgent({ spec, tools: [searchKb, lookupOrder] }, question, {
    memory,
    learning: store // (2)
  });
  return {
    items: result.learningItems.map((item) => `${item.tags.at(-1)} ${item.status} (${item.scope})`),
    memories: (await memory.list()).map((record) => `${record.scope}: ${record.content}`)
  };
}

/** One line per policy: the items the run captured, and how many memory records it wrote. */
export function describe(label: string, run: Awaited<ReturnType<typeof runWithPolicy>>): string {
  const items = run.items.length === 0 ? "no items" : run.items.join(", ");
  return `${label.padEnd(28)}${items}; ${run.memories.length} memory records`;
}

export async function main() {
  return runWithPolicy();
}

if (process.argv[1] === import.meta.filename) await main();
