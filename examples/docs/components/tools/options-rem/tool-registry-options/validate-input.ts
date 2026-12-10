// ToolRegistryOptions.validateInput: a registry you pass to createOmega is used as it is, so its
// own validateInput decides whether a call with bad arguments reaches the tool body.
import { agent, createOmega, createProviderFromModel, tool, ToolRegistry } from "@omega/core";

const add = tool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: { a: "number", b: "number" },
  execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
});

async function runWith(tools: ToolRegistry) {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    tools, // (1)
    agents: [
      agent({
        name: "Math",
        instructions: "Use the add tool.",
        model: "openai:gpt-4o-mini",
        tools: ["add"]
      })
    ]
  });
  const result = await app.run("What is 2 + 3?");
  return result.toolResults[0]!;
}

export async function main() {
  const unchecked = await runWith(new ToolRegistry().register(add)); // (2)
  const checked = await runWith(new ToolRegistry({ validateInput: true }).register(add)); // (3)
  return { unchecked, checked };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
