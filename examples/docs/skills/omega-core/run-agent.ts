// The omega-core skill's first example: one agent, one tool, run once with runAgent.
// skills/omega-core/SKILL.md includes lines of this file; its test runs it keyless.
import { runAgent, tool } from "@future-agi/omega-sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

  const result = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: "openai:gpt-6-luna", tools: [add] },
    "What is 27 + 15?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
