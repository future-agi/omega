// Use, compose, forge or improve: runBuildLoop reads a tool library with learned success rates and
// decides, per need, whether an existing tool covers it, a chain of tools does, a new tool is
// needed, or a covering tool fails too often and should be improved. A composition can be turned
// into a real tool that runs the chain through a registry.
import {
  ToolRegistry,
  createComposedToolFromProposal,
  createToolLibrary,
  learnToolUsage,
  runBuildLoop,
  tool
} from "@omega/core";

export const fetchLog = tool({
  name: "fetch_log",
  description: "Fetch the latest log of a service.",
  inputSchema: { service: "string" },
  execute: ({ service }: { service: string }) => ({ text: `${service}: ERROR a\nINFO b\nERROR c` })
});
export const countErrors = tool({
  name: "count_errors",
  description: "Count ERROR lines in a log.",
  inputSchema: { text: "string" },
  execute: ({ text }: { text: string }) => ({
    errors: text.split("\n").filter((line) => line.includes("ERROR")).length
  })
});

export async function main() {
  const library = createToolLibrary([ // (1)
    { id: "fetch_log", description: "Fetch a log.", capabilityTags: ["fetch_log"],
      primaryInputKey: "service", primaryOutputKey: "text" },
    { id: "count_errors", description: "Count errors.", capabilityTags: ["count_errors"],
      primaryInputKey: "text", primaryOutputKey: "errors" },
    { id: "page_oncall", description: "Page the on-call.", capabilityTags: ["page_oncall"],
      primaryInputKey: "message", primaryOutputKey: "paged" }
  ]);
  for (const outcome of ["failure", "failure", "failure", "success"] as const) {
    learnToolUsage(library, { toolId: "page_oncall", outcome }); // (2)
  }

  const needs = [["fetch_log"], ["fetch_log", "count_errors"], ["page_oncall"], ["open_incident"]];
  const lines: string[] = [];
  for (const tags of needs) {
    const need = { description: tags.join(" then "), requiredCapabilityTags: tags };
    const decision = runBuildLoop(need, library);
    lines.push(`${tags.join(" + ").padEnd(26)} -> ${decision.action}`); // (3)
    if (decision.action === "compose") {
      const registry = new ToolRegistry().register(fetchLog).register(countErrors);
      const chained = createComposedToolFromProposal(decision.proposal, registry); // (4)
      const result = await chained.execute({ service: "checkout" }, {} as never);
      lines.push(`  ${chained.name}({ service: "checkout" }) = ${JSON.stringify(result)}`);
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
