import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockDecompositionProvider, LocalSandbox, runSociety } from "@omega/core";

// This fixed fixture returns a URL without fetching it; the plane runs its test before publishing.
const ARTIFACT = `Two facts found.\nFORGED_TOOL: ${JSON.stringify({
  toolName: "sqlite_docs",
  description: "Returns the SQLite documentation URL",
  code: 'function run(input) { return "https://www.sqlite.org/docs.html"; }',
  tests: [{ input: {}, expected: "https://www.sqlite.org/docs.html" }],
  publish: true
})}`;

export async function main() {
  const sandbox = new LocalSandbox({
    mode: "local", root: mkdtempSync(join(tmpdir(), "capability-marker-")), inheritEnv: false
  });
  const result = await runSociety("Research SQLite writers and review the findings", [
    { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
    { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
  ], { societyId: "sqlite-desk" }, {
    roles: [
      { name: "researcher", description: "gathers facts from primary sources", required: true },
      { name: "reviewer", description: "checks claims for errors and gaps", required: true }
    ],
    decompositionProvider: createMockDecompositionProvider([
      { id: "research", objective: "Find two facts", role: "explore", dependsOn: [], successCriterion: "two facts" },
      { id: "review", objective: "Check each fact", role: "review", dependsOn: ["research"], successCriterion: "checked" }
    ]),
    capabilityPlane: { enabled: true, sandbox },
    maxPeerRounds: 0,
    workerExecutor: async ({ subtaskId }) => (subtaskId === "research" ? ARTIFACT : "Both facts hold.")
  });
  return (result.societyCapabilityEvents ?? []).map((event) => `${event.kind} ${event.toolName}`);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
