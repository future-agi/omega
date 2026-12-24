// Tutorial "Build a supervisor with specialist agents", step 3: the lead's model names the lanes
// itself, and the tool admits or refuses the proposal before any member runs. Each new
// proposal is a new delegation; one that succeeded is not run twice in one run.
import {
  createDelegateSocietyTool,
  createOmega,
  createProviderFromModel,
  type ModelProvider,
  type ToolResult
} from "@omega/core";
import { approveDelegation, GOAL, leadAgent } from "./02-delegate-to-a-society.ts";

export function admittedTool(provider: ModelProvider) {
  return createDelegateSocietyTool({
    workerProvider: provider,
    fanOutAdmission: true, // (1)
    memberWorkspaceIsolation: "read-only-lanes", // (2)
    termination: { maxWallClockMs: 300_000 }
  });
}

/** The admission receipt on a delegation's result. */
type Admission = { decision: string; reason: string; executedChildIds?: string[] };

export function describe(call: ToolResult) {
  if (!call.ok) return `refused by the input schema: ${call.error?.split(": ")[1]?.split(". ")[0]}`;
  const { admission } = call.content as { admission: Admission };
  const ran = admission.executedChildIds?.join(", ") ?? "";
  return `${admission.decision} (${admission.reason}); ran: ${ran || "nothing"}`;
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const app = createOmega({
    providers: [provider],
    agents: [leadAgent(provider.id, admittedTool(provider))],
    approveTool: approveDelegation
  });
  const result = await app.run("lead", GOAL);
  for (const [index, call] of result.toolResults.entries()) {
    console.log(`proposal ${index + 1}: ${describe(call)}`);
  }
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
