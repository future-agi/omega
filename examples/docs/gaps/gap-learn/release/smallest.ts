// Release operations, smallest example: one cycle of the online-eval worker. It judges a staging
// release on the smoke runs pinned to it and, because the window passes, promotes it.
import {
  InMemoryAgentReleaseOnlineEvalWorkerRunStore,
  InMemoryAgentReleaseRegistry,
  agent,
  createAgentOnlineEvalObservationsFromEvalSuiteResult,
  createOmega,
  createProviderFromModel,
  runAgentReleaseOnlineEvalWorkerCycle
} from "@omega/core";
import { CASES, V1 } from "./nightly.ts";

export async function main() {
  const model = "openai:gpt-4o-mini";
  const desk = agent({ id: "support-desk", name: "Support desk", instructions: V1, model });
  const registry = new InMemoryAgentReleaseRegistry();
  const release = await registry.createRelease({ // (1)
    agent: desk.spec,
    environment: "staging",
    policy: { id: "staging", requireContract: false, requireEvalPass: true }
  });

  const app = createOmega({ providers: [createProviderFromModel(model)], agents: [desk] });
  const smoke = await app.evaluate({ name: "store-smoke", cases: CASES }); // (2)
  const observations = createAgentOnlineEvalObservationsFromEvalSuiteResult(release, smoke);

  const run = await runAgentReleaseOnlineEvalWorkerCycle({ // (3)
    schedule: {
      id: "staging-hourly",
      intervalMs: 60 * 60 * 1000,
      statuses: ["review_required", "ready"],
      policy: { minObservations: 3, minPassRate: 1 },
      promotionGate: { mode: "auto_promote", targetEnvironment: "production" }
    },
    releases: [release],
    observations,
    releaseStore: registry,
    runStore: new InMemoryAgentReleaseOnlineEvalWorkerRunStore()
  });
  const [decision] = run.promotionDecisions;
  console.log(`${run.status}: ${decision?.summary}`);
  const promoted = await registry.listReleases({ status: "promoted" });
  for (const r of promoted) console.log(`now promoted: ${r.agentId} in ${r.environment}`);
  return { run, registry };
}

if (process.argv[1] === import.meta.filename) await main();
