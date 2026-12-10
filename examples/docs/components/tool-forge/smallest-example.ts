// Tool forge, smallest example: an agent with no tool for a percentile writes one mid-run. The
// forge tests the tool before adopting it, and the agent calls it on its next turn.
import {
  RuntimeToolForge,
  createIterativeCodegenFromProvider,
  createProviderFromModel,
  runAgent
} from "@omega/core";

export async function main() {
  const writer = createProviderFromModel("openai:gpt-4o-mini");
  const forge = new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(writer, { // (1)
      id: "tool-writer",
      name: "Tool writer",
      instructions: "Tool writer.",
      model: writer.id
    })
  });
  const result = await runAgent(
    {
      name: "Latency analyst",
      instructions: "Answer with numbers you computed. If no tool computes them, call forge_tool.",
      model: "openai:gpt-4o-mini",
      tools: [] // (2)
    },
    "Latency samples in ms: 120, 95, 310, 101, 99, 250, 102, 97, 400, 110. What is the p95?",
    { toolForgeEngine: forge } // (3)
  );
  for (const call of result.toolResults) console.log(`called ${call.name}: ok=${call.ok}`);
  const used = result.toolResults.find((call) => call.name === "p95_latency");
  console.log(`p95_latency returned ${JSON.stringify(used?.content)}`);
  console.log(`adopted tools: ${forge.registeredTools().map((t) => t.name).join(", ")}`); // (4)
  console.log(`answer: ${result.content}`);
  return { result, forge };
}

if (process.argv[1] === import.meta.filename) await main();
