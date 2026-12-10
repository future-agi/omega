// Catch route-policy drift on healthy traffic: this week's calls stay within every budget, but the
// trace does not carry the policy's id. That is a warning by default, and a failure when the
// schedule requires the id.
import {
  FileModelRoutePolicyStore,
  InMemoryTraceSink,
  createModelRouteOptimizationRecommendation,
  createProviderFromModel,
  modelRouter,
  runAgent,
  runModelRoutePolicyDriftWorkerCycle
} from "@omega/core";
import { join } from "node:path";

export async function main(dir: string) {
  const vendors = ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6"];
  const router = () => modelRouter({
    id: "support-model",
    providers: vendors.map((id) => createProviderFromModel(id))
  });
  const support = { name: "Support", instructions: "Answer briefly.", model: "support-model" };
  const serve = async (label: string) => {
    const trace = new InMemoryTraceSink();
    for (let n = 1; n <= 4; n += 1) {
      const question = `${label}, question ${n}: are you open?`;
      await runAgent(support, question, { providers: [router()], trace });
    }
    return trace.events;
  };
  const policies = new FileModelRoutePolicyStore(join(dir, "route-policies.json"));
  await policies.save({ // (1)
    recommendation: createModelRouteOptimizationRecommendation(await serve("Last week")),
    policyId: "support-routing",
    status: "promoted"
  });
  const thisWeek = await serve("This week"); // (2)

  for (const requirePolicyIdMatch of [false, true]) {
    const drift = await runModelRoutePolicyDriftWorkerCycle({
      schedule: {
        id: `route-drift-${requirePolicyIdMatch}`,
        intervalMs: 24 * 60 * 60 * 1000,
        minObservedCalls: 4,
        requirePolicyIdMatch, // (3)
        sinks: [{ id: "on-call", kind: "file", target: join(dir, "alerts.jsonl") }]
      },
      policies: await policies.list(),
      events: thisWeek,
      now: "2026-09-28T02:00:00.000Z"
    });
    const [comparison] = drift.comparisons;
    const warned = comparison?.checks.filter((check) => check.status !== "passed");
    const [alert] = drift.deliveryPlan?.alerts ?? []; // (4)
    console.log(`requirePolicyIdMatch ${requirePolicyIdMatch}: ${comparison?.status}, run ` +
      `${drift.status}; ${warned?.map((check) => `${check.id} ${check.status}`).join(", ")}; ` +
      `alert ${alert?.severity}`);
  }
}
