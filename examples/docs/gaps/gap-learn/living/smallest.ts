// Living agents, smallest example: deploy the order desk through LivingAgentService, record three
// graded runs, run one improvement tick, and read the version history.
import { LivingAgentService, makeHeldOutReplayer } from "@omega/core";
import { FIRST_SPEC, HELD_OUT, LOOK_IT_UP, seededSampler, solverFor } from "./desk.ts";

const AT = "2026-09-27T09:00:00.000Z";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const service = new LivingAgentService();
  service.deploy({ // (1)
    agentId: "order-desk",
    tenantScope: "acme",
    spec: FIRST_SPEC,
    tools: ["lookup_order"],
    successSignal: { kind: "explicit-reward" },
    createdAt: AT,
    improvementDeps: { // (2)
      dueDecider: () => ({ due: true }),
      criteria: { errorClassThreshold: 2, instructionGuards: { unverified_status: LOOK_IT_UP } }
    },
    promotionDeps: { // (3)
      replay: makeHeldOutReplayer(solverFor(model)),
      sampler: seededSampler(42)
    },
    heldOut: HELD_OUT
  });

  const guessed = { weakness: { errorClasses: { unverified_status: 1 } } };
  service.record("acme", "order-desk", { // (4)
    input: "Where is A-2?", outcome: "failure", executedScore: 0, metadata: guessed, at: AT
  });
  service.record("acme", "order-desk", {
    input: "Where is A-3?", outcome: "failure", executedScore: 0, metadata: guessed, at: AT
  });
  service.record("acme", "order-desk", {
    input: "Where is A-5?", outcome: "success", executedScore: 1, at: AT
  });

  const [tick] = await service.tick({ epoch: "2026-09-27" }); // (5)
  console.log(`tick: ${tick?.outcome}, now serving ${tick?.version}`);
  for (const version of service.history("acme", "order-desk").versions) { // (6)
    const { graded, passed } = version.score;
    console.log(`${version.version}: ${passed}/${graded} graded, active ${version.isActive}`);
  }
  console.log(service.agent("acme", "order-desk")?.spec);
  return service;
}

if (process.argv[1] === import.meta.filename) await main();
