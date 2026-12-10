// ModelRouteOptimizationOptions: which router to analyse, how much evidence it needs, the fallback
// rate that triggers a new route order, and the id of the policy it proposes.
import {
  createModelRouteOptimizationRecommendation,
  type ModelRouteOptimizationOptions
} from "@omega/core";
import { main as routerTrace } from "../../router-trace.ts";

export async function main() {
  const events = await routerTrace(); // (1)
  const cases: Record<string, ModelRouteOptimizationOptions> = {
    "defaults": {},
    "minCalls: 10": { minCalls: 10 }, // (2)
    "maxFallbackRate: 0.6": { maxFallbackRate: 0.6 }, // (3)
    "routerId: billing-model": { routerId: "billing-model" },
    "learnedPolicyId": { learnedPolicyId: "support-routing" }
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    const r = createModelRouteOptimizationRecommendation(events, options);
    const detail = r.action === "promote-stable-provider"
      ? `first ${r.routePriorities[0]?.providerId.split(":")[0]}, policy ${r.recommendedPolicy.id}`
      : r.action === "keep-policy"
        ? `fallback rate ${r.fallbackRate}`
        : `${r.routedCalls} routed call(s) on ${r.routerId}`;
    lines.push(`${label.padEnd(24)}${r.action.padEnd(25)}${detail}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
