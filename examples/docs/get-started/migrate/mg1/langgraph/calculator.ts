// The LangGraph quickstart's calculator agent, ported. Its graph (an llmCall node, a toolNode and a
// shouldContinue edge that loops between them) is the loop runAgent already runs, so the port is
// the three tools and one agent. The trace stands in for the llmCalls counter in the graph state.
import { InMemoryTraceSink, runAgent, tool } from "@omega/core";

const numbers = {
  a: { type: "number", description: "First number" },
  b: { type: "number", description: "Second number" }
};
type Pair = { a: number; b: number };

const arithmetic = (name: string, description: string, op: (a: number, b: number) => number) =>
  tool({ name, description, inputSchema: numbers, execute: ({ a, b }: Pair) => op(a, b) });

const add = arithmetic("add", "Add two numbers", (a, b) => a + b);
const multiply = arithmetic("multiply", "Multiply two numbers", (a, b) => a * b);
const divide = arithmetic("divide", "Divide two numbers", (a, b) => a / b);

export async function main() {
  const trace = new InMemoryTraceSink(); // (1)
  const result = await runAgent(
    {
      name: "Calculator",
      instructions:
        "You are a helpful assistant tasked with performing arithmetic on a set of inputs.",
      model: "openai:gpt-4o-mini",
      tools: [add, multiply, divide] // (2)
    },
    "Add 3 and 4.",
    { trace }
  );
  const llmCalls = trace.events.filter((event) => event.kind === "model.responded").length; // (3)
  for (const call of result.toolResults) {
    console.log(`[tool] ${call.name}: ${JSON.stringify(call.content)}`);
  }
  console.log(`[answer] ${result.content}`);
  console.log(`llmCalls: ${llmCalls}`);
  return { result, llmCalls };
}

if (process.argv[1] === import.meta.filename) await main();
