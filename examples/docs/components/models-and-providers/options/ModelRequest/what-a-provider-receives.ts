// What the runtime puts in each ModelRequest: a provider that records every request it receives,
// asks for one tool call, then answers from the tool's result.
import { agent, runAgent, tool, type ModelProvider, type ModelRequest } from "@omega/core";

export function recordingModel(seen: ModelRequest[]): ModelProvider {
  return {
    id: "recorder",
    supports: ["text"],
    async generate(request) {
      seen.push({ ...request, messages: [...request.messages] }); // (1)
      const answered = request.messages.some((message) => message.role === "tool");
      if (!answered) {
        const call = { id: "call_1", name: "lookup_order", arguments: { orderId: "A-1042" } };
        return { content: "", toolCalls: [call] }; // (2)
      }
      return { content: "Order A-1042 has shipped." };
    }
  };
}

export async function main(seen: ModelRequest[] = []) {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order by its id.",
    inputSchema: { orderId: "string" },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
  });
  const support = agent({
    name: "Support",
    instructions: "Answer order questions.",
    model: "recorder",
    tools: [lookupOrder]
  });
  const steady = { ...support, spec: { ...support.spec, temperature: 0.2 } }; // (3)
  const controller = new AbortController();
  return runAgent(steady, "Where is order A-1042?", {
    providers: [recordingModel(seen)],
    run: { metadata: { ticket: "T-7" }, signal: controller.signal } // (4)
  });
}

if (process.argv[1] === import.meta.filename) {
  const seen: ModelRequest[] = [];
  await main(seen);
  for (const [index, request] of seen.entries()) {
    const roles = request.messages.map((message) => message.role).join(", ");
    const tools = request.tools.map((schema) => schema.name).join(", ");
    console.log(`request ${index + 1}: ${roles} | tools: ${tools}`);
  }
}
