// How-to "Review research with a society": one member gathers facts, a second member reviews them,
// and runSociety runs the review after the research and hands it the research. Step 1 is the roles
// and candidates, step 2 the plan, step 3 the run, step 4 reading the result.
import { createMockDecompositionProvider, createProviderFromModel, runSociety } from "@omega/core";

export const roles = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true }
];
export const candidates = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" }, // (1)
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
];

// Step 2: the plan, with the review depending on the research.
export const plan = [
  {
    id: "research",
    objective: "Gather three facts about how SQLite handles concurrent writers, each with a source",
    role: "explore", // (1)
    dependsOn: [],
    successCriterion: "three numbered facts, each with a source"
  },
  {
    id: "review",
    objective: "Mark each fact supported or unsupported by the source it cites",
    role: "review",
    dependsOn: ["research"], // (2)
    successCriterion: "every fact marked supported or unsupported"
  }
];

// Step 3: run the society.
export async function main(goal = "Research how SQLite handles concurrent writers, then review") {
  const result = await runSociety(goal, candidates, { societyId: "sqlite-research" }, {
    roles,
    decompositionProvider: createMockDecompositionProvider(plan), // (1)
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"), // (2)
    maxPeerRounds: 0, askMember: false, // (3)
    termination: { maxWallClockMs: 300_000 } // (4)
  });

  // Step 4: read who ran what, whether it finished, and the merged artifact.
  for (const run of result.subtaskExecution ?? []) {
    console.log(`${run.subtaskId}: ${run.assignee} ${run.state} (attempts ${run.attempts})`);
  }
  console.log(`status: ${result.status}`); // (1)
  console.log(result.mergedArtifact);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
