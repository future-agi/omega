// The rot detector stops a run that is about to plan on an empty result. The report tool says it
// succeeded but returns no rows; without the detector the agent would answer from nothing.
import { createContextRotDetector, runAgent, tool, type RotDetector } from "@omega/core";

export async function main(
  rotDetector: RotDetector = createContextRotDetector(), // (1)
  model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini"
) {
  const salesReport = tool({
    name: "sales_report",
    description: "Read last week's sales rows.",
    inputSchema: { region: "string" },
    annotations: { readOnly: true },
    execute: () => [] // (2)
  });
  const result = await runAgent(
    { name: "Analyst", instructions: "Summarise the report.", model, tools: [salesReport] },
    "How did EMEA do last week?",
    { rotDetector }
  );
  const signal = result.contextRot?.[0];
  console.log(`signal: ${signal?.kind} on ${signal?.toolName}, disposition ${signal?.disposition}`);
  console.log(`answer: ${JSON.stringify(result.content)}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
