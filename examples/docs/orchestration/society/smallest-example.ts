// Societies, smallest working example: two candidates bid for two roles, a fixed plan names two
// subtasks, and each subtask runs on the member whose role fits it, the review after the research.
import { createMockDecompositionProvider, createProviderFromModel, runSociety } from "@omega/core";

export async function main() {
  const roles = [
    { name: "researcher", description: "gathers facts from primary sources", required: true },
    { name: "reviewer", description: "checks claims for errors and gaps", required: true }
  ];
  const candidates = [
    { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" }, // (1)
    { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
  ];
  const plan = [
    {
      id: "research",
      objective: "Find two facts about SQLite writers",
      role: "explore",
      dependsOn: [],
      successCriterion: "two facts, each with a source"
    },
    {
      id: "review",
      objective: "Check each fact",
      role: "review",
      dependsOn: ["research"], // (2)
      successCriterion: "every fact marked supported or not"
    }
  ];

  const goal = "Research SQLite writers and review the findings";
  const result = await runSociety(goal, candidates, { societyId: "sqlite-research" }, {
    roles,
    decompositionProvider: createMockDecompositionProvider(plan), // (3)
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"), // (4)
    maxPeerRounds: 0, askMember: false
  });
  for (const run of result.subtaskExecution ?? []) {
    console.log(`${run.subtaskId}: ${run.assignee} ${run.state} (attempts ${run.attempts})`);
  }
  console.log(`status: ${result.status}`);
  console.log(result.mergedArtifact);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
