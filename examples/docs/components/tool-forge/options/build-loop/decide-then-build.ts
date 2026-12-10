// RunBuildLoopOptions: how much evidence routes a tool to "improve", what a compose or forge
// decision carries, and acting on a forge decision with the forge until the loop says "use".
import {
  RuntimeToolForge,
  composeTool,
  createToolLibrary,
  learnToolUsage,
  runBuildLoop,
  type ComposableToolDescriptor,
  type IterativeCodegenPort
} from "@omega/core";

const tools: ComposableToolDescriptor[] = [
  { id: "fetch_log", description: "Fetch a service log.", capabilityTags: ["fetch_log"],
    primaryInputKey: "service", primaryOutputKey: "text", readOnly: true },
  { id: "count_errors", description: "Count ERROR lines.", capabilityTags: ["count_errors"],
    primaryInputKey: "text", primaryOutputKey: "errors", readOnly: true }
];

const writer: IterativeCodegenPort = {
  generate: () => ({
    code: "function open_incident(input) { return { incident: 'INC-' + input.title.length }; }",
    description: "Open an incident with a title.",
    tests: [
      { name: "id", input: { title: "db" }, assertion: "equals", expected: { incident: "INC-2" } }
    ],
    inputSchema: { title: { type: "string" } }
  })
};

export async function main() {
  const library = createToolLibrary(tools);
  learnToolUsage(library, { toolId: "fetch_log", outcome: "success", latencyMs: 120, // (1)
    taskContext: "checkout incident" });
  learnToolUsage(library, { toolId: "fetch_log", outcome: "failure", latencyMs: 900 });
  const entry = library.entries.get("fetch_log")!;
  const lines = [`fetch_log: ${entry.successCount}/${entry.invocationCount} ok, ` +
    `ewma ${entry.ewmaLatencyMs} ms, contexts ${JSON.stringify(entry.successfulTaskContexts)}`];

  const fetch = { description: "fetch the checkout log", requiredCapabilityTags: ["fetch_log"] };
  lines.push(`default: ${runBuildLoop(fetch, library).action}`); // (2)
  lines.push(`improvementThreshold 0.4: ${
    runBuildLoop(fetch, library, { improvementThreshold: 0.4 }).action}`);
  lines.push(`minObservedInvocations 3: ${
    runBuildLoop(fetch, library, { minObservedInvocations: 3 }).action}`);

  const chain = runBuildLoop(
    { description: "count checkout errors", requiredCapabilityTags: ["fetch_log", "count_errors"] },
    library,
    { composeOptions: { gluePort: { generateGlueRef: (ids) => `pipe:${ids.join("|")}` } } } // (3)
  );
  if (chain.action === "compose") lines.push(`compose: ${chain.proposal.implementationRef}`);
  lines.push(`composeTool when one tool covers the need: ${composeTool(tools, fetch)}`); // (4)

  const incident = { description: "open an incident", requiredCapabilityTags: ["open_incident"] };
  const decision = runBuildLoop(incident, library, {
    gapReason: "No incident tracker tool.", // (5)
    metadata: { ticket: "OPS-12" },
    codegenPort: { generateImplementationRef: (gap) => `tools/${gap.capability}.ts`,
      generateImprovementRef: (stats) => `tools/${stats.toolName}.next.ts` }
  });
  if (decision.action === "forge") {
    const { gap, proposal } = decision;
    lines.push(`forge: reason=${gap.reason} ref=${proposal.implementationRef} ` +
      `metadata=${JSON.stringify(proposal.metadata)} verified=${proposal.verified}`);
    const forge = new RuntimeToolForge({ codegen: writer });
    const built = await forge.forge({ ...decision.gap, turn: 1 }); // (6)
    lines.push(`forged: adopted=${built.adopted}`);
    const grown = createToolLibrary([...tools, { id: "open_incident", // (7)
      description: "Open an incident.", capabilityTags: ["open_incident"],
      primaryInputKey: "title", primaryOutputKey: "incident" }]);
    lines.push(`next decision: ${runBuildLoop(incident, grown).action}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
