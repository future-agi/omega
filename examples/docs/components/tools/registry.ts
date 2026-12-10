// A ToolRegistry you build yourself: register, list and execute tools outside a run.
import { tool, ToolRegistry, type ToolExecutionContext } from "@omega/core";

export const addTool = tool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: { a: "number", b: "number" },
  execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
});

export async function main(context: ToolExecutionContext) {
  const loose = new ToolRegistry().register(addTool); // (1)
  const strict = new ToolRegistry({ validateInput: true }).register(addTool); // (2)

  const bad = { a: "2", b: 3 };
  return {
    loose: await loose.execute("add", bad, context), // (3)
    strict: await strict.execute("add", bad, context),
    missing: await strict.execute("subtract", { a: 1, b: 2 }, context), // (4)
    offered: strict.schemas().map((schema) => schema.name)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main({} as ToolExecutionContext));
