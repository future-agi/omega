// Fix for a society stopped by its wall clock: raise the termination limits. Each member gets
// perSubtaskMs, capped by what is left of maxWallClockMs (60 seconds by default).
import { createMockDecompositionProvider, createProviderFromModel, runSociety } from "@omega/core";
import { CANDIDATES, PLAN, ROLES } from "./crew.ts";

export async function main() {
  const result = await runSociety("Research SQLite writers and review the findings", CANDIDATES, {
    societyId: "sqlite-research"
  }, {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider(PLAN),
    workerProvider: createProviderFromModel("openai:gpt-4o-mini"),
    maxPeerRounds: 0,
    termination: { maxWallClockMs: 10 * 60_000, perSubtaskMs: 3 * 60_000 } // (1)
  });
  return { status: result.status, terminatedBy: result.terminatedBy };
}
