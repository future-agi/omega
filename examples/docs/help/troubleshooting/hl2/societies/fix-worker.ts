// Fix for a society that reports "completed" with placeholder artifacts: give it a worker. With
// neither workerProvider nor workerExecutor, no model runs.
import { createMockDecompositionProvider, createProviderFromModel, runSociety } from "@omega/core";
import { CANDIDATES, PLAN, ROLES } from "./crew.ts";

export async function main() {
  const result = await runSociety("Research SQLite writers and review the findings", CANDIDATES, {
    societyId: "sqlite-research"
  }, {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider(PLAN),
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"), // (1)
    maxPeerRounds: 0
  });
  return { status: result.status, artifact: result.mergedArtifact };
}
