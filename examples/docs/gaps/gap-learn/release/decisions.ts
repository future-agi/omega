// Judge releases on their online runs: the same passing window under each gate mode, and once more
// on the release the last cycle promoted, with its window kept off the release.
import {
  InMemoryAgentReleaseRegistry,
  agent,
  createAgentOnlineEvalObservationsFromEvalSuiteResult,
  createOmega,
  createProviderFromModel,
  runAgentReleaseOnlineEvalWorkerCycle,
  type AgentReleaseOnlineEvalPromotionMode,
  type AgentReleaseRecord,
  type EvalSuiteResult
} from "@omega/core";
import { CASES, V1 } from "./nightly.ts";

type Mode = AgentReleaseOnlineEvalPromotionMode;

export async function main() {
  const model = "openai:gpt-4o-mini";
  const desk = agent({ id: "support-desk", name: "Support desk", instructions: V1, model });
  const registry = new InMemoryAgentReleaseRegistry();
  const staged = await registry.createRelease({
    agent: desk.spec,
    environment: "staging",
    policy: { id: "staging", requireContract: false, requireEvalPass: true }
  });
  const app = createOmega({ providers: [createProviderFromModel(model)], agents: [desk] });
  const smoke: EvalSuiteResult = await app.evaluate({ name: "store-smoke", cases: CASES });

  const judge = async (release: AgentReleaseRecord, mode: Mode, attachWindowEvidence = true) => {
    const run = await runAgentReleaseOnlineEvalWorkerCycle({
      schedule: {
        id: `smoke-${mode}`,
        intervalMs: 60 * 60 * 1000,
        statuses: ["review_required", "ready", "promoted"],
        policy: { minObservations: 3, minPassRate: 1 },
        promotionGate: { mode, targetEnvironment: "production", attachWindowEvidence } // (1)
      },
      releases: [release],
      observations: createAgentOnlineEvalObservationsFromEvalSuiteResult(release, smoke), // (2)
      releaseStore: registry
    });
    const [decision] = run.promotionDecisions;
    console.log(`${release.environment} ${mode}: ${decision?.status}, run ${run.status}`);
    return decision;
  };
  await judge(staged, "observe");
  await judge(staged, "gate");
  const promotion = await judge(staged, "auto_promote");
  const promoted = await registry.getRelease(promotion!.promotedReleaseId!); // (3)
  await judge(promoted!, "auto_promote", false); // (4)
  return { registry, smoke };
}

if (process.argv[1] === import.meta.filename) await main();
