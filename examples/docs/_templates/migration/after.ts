// Template: the "After" tab of a migration page: the same task in Omega, run and tested in CI.
// Keep the names and the task identical to before/, so the reader can compare line by line.
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

  const result = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: "openai:gpt-4o-mini", tools: [add] },
    "What is 27 + 15?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
