// Template: a tutorial challenge's solution. The page shows it inside a
// <details><summary>Solution</summary> block, included from here, and the test beside it runs it
// like every step.
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const subtract = tool({
    name: "subtract",
    description: "Subtract b from a.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ difference: a - b })
  });

  const result = await runAgent(
    {
      name: "Math",
      instructions: "Use the subtract tool.",
      model: "openai:gpt-4o-mini",
      tools: [subtract]
    },
    "What is 27 - 15?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
