// Template: the "Minimal example" of an integration page. It names the vendor's model id and
// nothing else vendor-specific: the key comes from the vendor's environment variable. Build any
// provider inside main(), never at module load, so the test's replay can serve it.
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

  const result = await runAgent(
    {
      name: "Math",
      instructions: "Use the add tool.",
      model: "anthropic:claude-sonnet-4-6",
      tools: [add]
    },
    "What is 27 + 15?"
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
