// Tutorial "Build a supervisor with specialist agents", step 2: the lead hands the whole goal to a
// society with one tool call. The society's planner splits the goal into lanes with dependencies,
// one member runs each lane, lanes with no dependency between them run at the same time, and the
// lead answers from the merged result.
import {
  agent,
  createDelegateSocietyTool,
  createOmega,
  createProviderFromModel,
  type ModelProvider,
  type SocietyTreeStreamEvent,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@future-agi/omega-core";

export const GOAL =
  "Pick a supplier for 500 widgets needed within 14 days. " +
  "Quotes: Acme $12.50 a widget, 9 days; Bolt $11.00 a widget, 21 days.";

export function delegateTool(
  provider: ModelProvider,
  onSocietyEvent: (event: SocietyTreeStreamEvent) => void = () => {}
) {
  return createDelegateSocietyTool({
    workerProvider: provider, // (1)
    decompositionProvider: provider, // (2)
    maxConcurrentSubtasks: 2, // (3)
    defaultDepth: 0, // (4)
    maxPeerRounds: 0, askMember: false,
    termination: { maxWallClockMs: 300_000 },
    onSocietyEvent // (5)
  });
}

// The delegation tool is high risk. Approve this text-only team; other tools remain refused.
export const approveDelegation: ToolApprovalHandler = async (request) => ({
  approved: request.toolName === "delegate_to_society",
  reason: "The purchasing team may delegate text-only work.",
  reviewerId: "purchasing-policy"
});

export function leadAgent(model: string, delegate: ToolDefinition) {
  return agent({
    id: "lead",
    name: "Purchasing lead",
    instructions:
      "You run a purchasing desk. Hand work with several parts to delegate_to_society, then " +
      "answer from its mergedArtifact. Say so when executionSucceeded is not true.",
    model,
    tools: [delegate]
  });
}

/** What the lead reads from the tool's result. */
export interface Delegation {
  readonly executionSucceeded?: boolean;
  readonly completedMemberCount?: number;
  readonly mergedArtifact?: string;
  readonly completedMemberResults?: readonly { subtaskId: string; status: string }[];
}

/** Prints each lane as it starts, with how many lanes are running at that moment. */
export function laneLog() {
  let running = 0;
  return (event: SocietyTreeStreamEvent) => {
    if (event.kind === "agent.task.completed") running -= 1;
    if (event.kind !== "agent.task.delegated") return;
    running += 1;
    console.log(`lane ${String(event.metadata?.subtaskId)} starts (${running} running)`);
  };
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const delegate = delegateTool(provider, laneLog()); // (1)
  const app = createOmega({
    providers: [provider], agents: [leadAgent(provider.id, delegate)], approveTool: approveDelegation
  });
  const result = await app.run("lead", GOAL);

  const call = result.toolResults.find((each) => each.name === delegate.name);
  const delegation = call?.content as Delegation | undefined;
  const lanes = delegation?.completedMemberResults ?? [];
  console.log(`lead tool calls: ${result.toolResults.length}`);
  console.log(`lanes: ${lanes.map((lane) => `${lane.subtaskId} ${lane.status}`).join(", ")}`);
  console.log(`executionSucceeded: ${delegation?.executionSucceeded}`); // (2)
  console.log(`lead: ${String(result.content)}`);
  return { result, delegation };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
