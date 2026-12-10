// A lead agent that fans out by itself: `wide_research` is a tool, so the lead's model decides when
// to research many items at once. Each item is one call to the same provider; the tool returns one
// report, and a batch over `maxItems` is refused with advice to split it.
import { createProviderFromModel, createWideResearchTool, runAgent } from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const provider = createProviderFromModel(model);
  const wideResearch = createWideResearchTool({
    provider, // (1)
    maxItems: 5, // (2)
    defaultConcurrency: 3
  });

  const result = await runAgent(
    {
      name: "Vendor scout",
      instructions: "Use wide_research to check each vendor, then answer in one line per vendor.",
      model,
      tools: [wideResearch]
    },
    "Do Acme, Bolt and Cobalt ship to Portugal?",
    { providers: [provider] }
  );

  for (const call of result.toolResults) {
    const report = call.content as { total: number; succeeded: number; concurrency: number };
    const done = `${report.succeeded}/${report.total}`;
    console.log(`${call.name}: ${done} items, width ${report.concurrency}`);
  }
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
