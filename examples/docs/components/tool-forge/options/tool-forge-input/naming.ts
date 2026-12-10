// ToolForgeInput: the capability becomes the tool's name, the reason reaches the code writer, and
// an empty capability forges nothing. ToolForgeResult says what happened.
import { RuntimeToolForge, type IterativeCodegenPort } from "@omega/core";

export const reasonsSeen: string[] = [];
const writer: IterativeCodegenPort = {
  generate: (gap) => {
    reasonsSeen.push(gap.reason); // (1)
    return {
      code: "function tool(input) { return { upper: String(input.text).toUpperCase() }; }",
      description: "Upper-cases text.",
      tests: [
        { name: "hi", input: { text: "hi" }, assertion: "equals", expected: { upper: "HI" } }
      ],
      inputSchema: { text: { type: "string" } }
    };
  }
};

export async function main() {
  const forge = new RuntimeToolForge({ codegen: writer, maxForgesPerRun: 2 });
  const lines: string[] = [];
  const inputs = [
    { capability: "   ", reason: "nothing to build", turn: 1 }, // (2)
    { capability: "Upper-case text (ASCII)", reason: "Headlines must be upper case.", turn: 2 },
    { capability: "x".repeat(80), reason: "A very long capability.", turn: 3 }
  ];
  for (const input of inputs) {
    const outcome = await forge.forge(input);
    const rounds = (outcome.result as { rounds?: unknown[] }).rounds?.length ?? 0;
    const { adopted, forgesUsed } = outcome;
    lines.push(`adopted=${adopted} forgesUsed=${forgesUsed} rounds=${rounds}`); // (3)
    if (!outcome.adopted) lines.push(`  result: ${JSON.stringify(outcome.result)}`);
    if (outcome.hint) lines.push(`  hint: ${outcome.hint.slice(0, 60)}...`);
  }
  const names = forge.registeredTools().map((tool) => `${tool.name} (${tool.name.length})`); // (4)
  lines.push(`tools: ${names.join(", ")}`);
  lines.push(`reasons the writer saw: ${reasonsSeen.join(" | ")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
