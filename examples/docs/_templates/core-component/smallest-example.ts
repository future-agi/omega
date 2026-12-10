// Template: the "Smallest working example" of a core-component page. The page includes the whole
// file, so it shows every import. Copy it to examples/docs/<area>/<slug>.ts and keep its shape:
// one exported async main() that returns what the test checks, and the last line that runs main()
// only when the file is executed directly.
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

  const math = {
    name: "Math",
    instructions: "Use the add tool.",
    model: "openai:gpt-4o-mini",
    tools: [add]
  };
  const result = await runAgent(math, "What is 27 + 15?");
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
