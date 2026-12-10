// ModelRoutePolicyRecordFilter: find policy records by policy, router, status, release, people and
// tags. Every field set must match; results come newest first.
import {
  InMemoryModelRoutePolicyStore,
  createModelRouteOptimizationRecommendation
} from "@omega/core";
import { main as routerTrace } from "../../router-trace.ts";

export async function main() {
  const events = await routerTrace();
  const store = new InMemoryModelRoutePolicyStore();
  const support = createModelRouteOptimizationRecommendation(events);
  const billing = createModelRouteOptimizationRecommendation(events, { routerId: "billing-model" });
  await store.save({
    recommendation: support,
    status: "promoted",
    releaseId: "2026-09-25",
    ownerId: "platform-team",
    reviewerId: "on-call-lead",
    tags: ["support", "weekly"]
  });
  await store.save({
    recommendation: billing,
    ownerId: "billing-team",
    tags: ["billing", "weekly"]
  });

  const queries = {
    "all": undefined,
    '"learned-billing-model-routing-policy"': "learned-billing-model-routing-policy", // (1)
    "{ routerId: support-model }": { routerId: "support-model" },
    "{ status: promoted }": { status: "promoted" as const },
    "{ statuses: [candidate, accepted] }": {
      statuses: ["candidate" as const, "accepted" as const]
    },
    "{ releaseId: 2026-09-25 }": { releaseId: "2026-09-25" },
    "{ ownerId: billing-team }": { ownerId: "billing-team" },
    "{ reviewerId: on-call-lead }": { reviewerId: "on-call-lead" },
    "{ tag: weekly }": { tag: "weekly" },
    "{ tags: [weekly, support] }": { tags: ["weekly", "support"] },
    "{ tag: weekly, limit: 1 }": { tag: "weekly", limit: 1 } // (2)
  };
  const lines: string[] = [];
  for (const [label, filter] of Object.entries(queries)) {
    const found = await store.list(filter);
    lines.push(`${label.padEnd(40)} ${found.map((r) => r.routerId).join(", ")}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
