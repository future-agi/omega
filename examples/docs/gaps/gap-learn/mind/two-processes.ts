// Persistent mind, complex example: a lesson that outlives the process. Process 1 runs a support
// agent whose knowledge base times out; its automatic learning promotes the failure into memory,
// and a capability is published. Process 2 opens the same directory, recalls the lesson before
// its first model call, and goes straight to the order lookup.
import { createLocalUnifiedMind, runAgent, tool, type AgentSpec } from "@omega/core";

const searchKb = tool({
  name: "search_kb",
  description: "Look up a help-center article by topic.",
  inputSchema: { topic: "string" },
  execute: () => {
    throw new Error("knowledge base timed out on order status questions");
  }
});
const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export async function main(phase: "teach" | "recall", dir: string, model = "openai:gpt-4o-mini") {
  const mind = createLocalUnifiedMind(dir, { writerAgentId: "support-bot" }); // (1)
  const spec: AgentSpec = {
    id: "support-bot",
    name: "Support bot",
    instructions: "Answer order questions. Check the knowledge base unless memory says otherwise.",
    model,
    tools: ["search_kb", "lookup_order"],
    learning: { mode: "automatic" }, // (2)
    memory: { enabled: true, scopes: ["agent"] } // (3)
  };
  const question = `What is the status of order ${phase === "teach" ? "A-1042" : "A-2001"}?`;
  const result = await runAgent({ spec, tools: [searchKb, lookupOrder] }, question, {
    memory: mind.memory, // (4)
    learning: mind.learning
  });
  const tools = result.toolResults.map((r) => `${r.name}${r.ok ? "" : " (failed)"}`).join(", ");
  const lines = [`${phase}: tools ${tools}`];
  if (phase === "teach") {
    await mind.capabilities.publish({ // (5)
      id: "order-status-without-kb",
      goalId: "support",
      name: "order status without the knowledge base",
      payload: "call lookup_order when search_kb times out",
      fitness: 0.9
    });
    const promoted = result.learningItems.filter((item) => item.status === "promoted").length;
    const stored = (await mind.memory.list("agent")).length;
    lines.push(`teach: ${promoted} lessons promoted, ${stored} memory records on disk`);
  } else {
    const recalled = result.memoriesRecalled?.map((record) => record.content) ?? []; // (6)
    const [capability] = await mind.capabilities.recall(1);
    lines.push(`recall: remembered "${recalled.join("; ")}"`);
    lines.push(`recall: capability "${capability?.name}" (fitness ${capability?.fitness})`);
  }
  lines.push(`${phase}: answer "${result.content}"`);
  for (const line of lines) console.log(line);
  return { result, lines, stored: await mind.memory.list() };
}

if (process.argv[1] === import.meta.filename) {
  const phase = process.argv[2] === "recall" ? "recall" : "teach";
  await main(phase, process.argv[3] ?? ".omega/mind", process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini");
}
