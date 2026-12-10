import { createFullAccessAgentToolkit, RuntimeToolForge, type IterativeCodegenPort, type ToolExecutionContext } from "@omega/core";

const SLUGIFY = "function slugify(input) { return input.text.trim().toLowerCase().split(/\\s+/).join('-'); }";

// A code writer (your own, or a model behind createIterativeCodegenFromProvider) that sends a test.
const writer: IterativeCodegenPort = {
  generate: () => ({
    code: SLUGIFY,
    description: "Turns a title into a URL slug.",
    tests: [{ name: "two words", input: { text: "Release Notes" }, assertion: "equals", expected: "release-notes" }],
    inputSchema: { text: { type: "string" } }
  })
};

export async function main() {
  const forge = new RuntimeToolForge({ codegen: writer });
  const forged = await forge.forge({ capability: "slugify", reason: "No slug tool.", turn: 1 });

  const toolkit = createFullAccessAgentToolkit();
  const attached = await toolkit.registry.get("forge_tool")!.execute(
    { name: "slugify", code: SLUGIFY, smokeTest: { input: { text: "Release Notes" }, expected: "release-notes" } },
    {} as ToolExecutionContext
  );
  return { forged, attached, forge, toolkit };
}

if (process.argv[1] === import.meta.filename) console.log((await main()).forged.hint);
