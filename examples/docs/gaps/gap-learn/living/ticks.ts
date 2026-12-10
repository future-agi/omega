// Run cycles on a schedule: the service ticks every deployed agent once per epoch. A lease makes a
// second tick for the same epoch a no-op, and each agent reports its own outcome.
import { LivingAgentService, makeHeldOutReplayer, type CycleLease } from "@omega/core";
import { FIRST_SPEC, HELD_OUT, seededSampler, solverFor } from "./desk.ts";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const service = new LivingAgentService();
  for (const [tenantScope, due] of [["acme", true], ["globex", false]] as const) {
    service.deploy({
      agentId: "order-desk", tenantScope, spec: FIRST_SPEC, tools: ["lookup_order"],
      successSignal: { kind: "explicit-reward" }, createdAt: "2026-09-27T09:00:00.000Z",
      improvementDeps: { dueDecider: () => ({ due }) }, // (1)
      promotionDeps: { replay: makeHeldOutReplayer(solverFor(model)), sampler: seededSampler(42) },
      heldOut: HELD_OUT
    });
  }
  const claimed = new Set<string>();
  const lease: CycleLease = { // (2)
    acquire: (cycleKey) => (claimed.has(cycleKey) ? false : (claimed.add(cycleKey), true))
  };
  for (const attempt of ["02:00", "02:00 again"]) {
    const outcomes = await service.tick({ epoch: "2026-09-28", lease }); // (3)
    const each = outcomes.map((o) => `${o.tenantScope} ${o.outcome} at ${o.version}`);
    console.log(`${attempt}: ${each.join("; ")}`);
  }
  return service;
}

if (process.argv[1] === import.meta.filename) await main();
