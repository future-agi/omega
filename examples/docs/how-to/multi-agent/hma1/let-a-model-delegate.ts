// How-to "Let a model delegate": a lead agent gets a delegate_to_society tool. When its model calls
// the tool with a task, the tool runs a society on it, one member per lane, and returns the merged
// result, which the lead answers from. Step 1 is the lanes, step 2 the tool, step 3 the lead and
// its app, step 4 reading the delegation. The fan-out admission variant is `admittedTool`.
import {
  agent,
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  createOmega,
  createProviderFromModel
} from "@omega/core";

export const lanes = [
  {
    id: "prices",
    objective: "List the monthly price of each plan tier",
    role: "explore",
    dependsOn: [],
    successCriterion: "every tier has a price"
  },
  {
    id: "limits",
    objective: "List the seat limit of each plan tier",
    role: "explore",
    dependsOn: [],
    successCriterion: "every tier has a seat limit"
  }
];

/** What the lead reads from the tool's result. */
export interface Delegation {
  readonly executionSucceeded?: boolean;
  readonly completedMemberCount?: number;
  readonly mergedArtifact?: string;
  readonly answerConstraint?: string;
}

export async function main(question = "Compare our plan tiers: price and seat limit for each.") {
  // Step 2: the tool.
  const delegate = createDelegateSocietyTool({
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"), // (1)
    decompositionProvider: createMockDecompositionProvider(lanes), // (2)
    defaultDepth: 0, // (3)
    maxPeerRounds: 0, askMember: false,
    termination: { maxWallClockMs: 300_000 }
  });

  // Step 3: the lead, which decides whether to call it.
  const lead = agent({
    id: "lead",
    name: "Plans lead",
    instructions: "Answer plan questions. Delegate work with independent parts to the society.",
    model: "openai:gpt-4o-mini",
    tools: [delegate] // (1)
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [lead], approveTool: async (request) => ({ approved: request.toolName === "delegate_to_society" }) // (2)
  });
  const result = await app.run("lead", question);

  // Step 4: read what the delegation did, not only that the tool returned.
  const call = result.toolResults.find((toolResult) => toolResult.name === delegate.name);
  const delegation = call?.content as Delegation | undefined;
  console.log(`delegated: ${call !== undefined}`);
  console.log(`executionSucceeded: ${delegation?.executionSucceeded}`); // (1)
  console.log(`lanes finished: ${delegation?.completedMemberCount}`);
  console.log(`answer: ${String(result.content)}`);
  return { result, delegation };
}

// Variation: the model names the lanes itself, and the tool admits or refuses them before any runs.
export function admittedTool() {
  return createDelegateSocietyTool({
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"),
    fanOutAdmission: true, // (1)
    memberWorkspaceIsolation: "read-only-lanes", // (2)
    termination: { maxWallClockMs: 300_000 }
  });
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
