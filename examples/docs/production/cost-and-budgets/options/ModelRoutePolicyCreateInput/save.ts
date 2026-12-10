// ModelRoutePolicyCreateInput: record a route recommendation as a versioned policy. A new record
// starts as a candidate, which the runtime ignores until someone promotes it.
import {
  InMemoryModelRoutePolicyStore,
  createModelRouteOptimizationRecommendation
} from "@omega/core";
import { main as routerTrace } from "../../router-trace.ts";

export async function main() {
  const recommendation = createModelRouteOptimizationRecommendation(await routerTrace());
  const store = new InMemoryModelRoutePolicyStore();

  const plain = await store.save({ recommendation }); // (1)
  const again = await store.save({ recommendation }); // (2)
  const reviewed = await store.save({
    recommendation,
    policyId: "support-routing", // (3)
    status: "accepted",
    releaseId: "2026-09-25",
    ownerId: "platform-team",
    reviewerId: "on-call-lead",
    reviewNotes: "Anthropic answered every question OpenAI failed.",
    tags: ["support"],
    metadata: { window: "last 4 support questions" }
  });
  const eu = await store.save({
    recommendation,
    policyId: "support-routing",
    routerId: "support-eu" // (4)
  });

  const show = (r: typeof plain) =>
    `${r.policyId} v${r.version} on ${r.routerId}: ${r.status}, tags ${r.tags.join(" ")}` +
    `${r.reviewedAt !== undefined ? ", reviewed" : ""}`;
  const lines = [
    show(plain),
    `saved again: ${again.id === plain.id ? "same record" : "new record"}`,
    show(reviewed),
    show(eu)
  ];
  for (const line of lines) console.log(line);
  return { plain, again, reviewed, eu };
}

if (process.argv[1] === import.meta.filename) await main();
