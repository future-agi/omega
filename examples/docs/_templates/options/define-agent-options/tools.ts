// Template: an options example, one file per option or option group
// (examples/docs/<area>/options/<TypeName>/<group>.ts). Show each value of the option side by side;
// the test asserts what each value does, not only that the code runs.
import { runAgent, tool } from "@omega/sdk";

export async function main() {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });

  // tools: [add] offers the agent exactly the tools listed.
  const withTools = await runAgent(
    { name: "Math", instructions: "Use the add tool.", model: "openai:gpt-4o-mini", tools: [add] },
    "What is 27 + 15?"
  );

  // tools: [] offers the agent no tools at all.
  const withoutTools = await runAgent(
    { name: "Greeter", instructions: "Answer briefly.", model: "openai:gpt-4o-mini", tools: [] },
    "Say hello."
  );

  return { withTools, withoutTools };
}

if (process.argv[1] === import.meta.filename) await main();
