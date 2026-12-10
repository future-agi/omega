// The worker process of the durable-dispatch example: a society run whose subtasks go through a
// durable queue file. The host dies (SIGKILL) while it holds the lease on the second subtask.
import { createMockDecompositionProvider, runSociety } from "@omega/core";

export const CANDIDATES = [
  { id: "analyst", name: "Analyst", capabilities: "gathers information explores problem space" },
  { id: "builder", name: "Builder", capabilities: "implements solution" },
  { id: "reviewer", name: "Reviewer", capabilities: "reviews critiques correctness" }
];

export const GOAL = "Rotate the billing service's API keys";

/** List the keys, then rotate them: the rotation depends on the list. */
export const PLAN = [
  { id: "list-keys", objective: "List the billing service's API keys and what uses each one", role: "explore", dependsOn: [], successCriterion: "every key listed with its users" },
  { id: "rotate-keys", objective: "Rotate each listed key and update what uses it", role: "implement", dependsOn: ["list-keys"], successCriterion: "every key rotated" }
];

export async function main(queueFilePath = process.argv[2] ?? "") {
  return runSociety(GOAL, CANDIDATES, { societyId: "key-rotation" }, {
    decompositionProvider: createMockDecompositionProvider(PLAN),
    maxPeerRounds: 0,
    durableDispatch: { enabled: true, queueFilePath, workerId: "night-shift" }, // (1)
    workerExecutor: async ({ subtaskId }) => {
      if (subtaskId === "rotate-keys") process.kill(process.pid, "SIGKILL"); // (2)
      return "keys: billing-live (checkout, invoices), billing-test (staging)";
    }
  });
}

if (process.argv[1] === import.meta.filename) await main();
