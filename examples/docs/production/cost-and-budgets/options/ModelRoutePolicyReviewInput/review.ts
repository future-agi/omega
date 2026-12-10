// ModelRoutePolicyReviewInput: move a policy version through review. Promoting one version
// supersedes the version promoted before it, on the same policy and router.
import {
  InMemoryModelRoutePolicyStore,
  createModelRouteOptimizationRecommendation
} from "@omega/core";
import { main as routerTrace } from "../../router-trace.ts";

export async function main() {
  const store = new InMemoryModelRoutePolicyStore();
  const monday = await routerTrace();
  const v1 = await store.save({
    recommendation: createModelRouteOptimizationRecommendation(monday)
  });
  await store.review(v1.id, {
    status: "accepted", // (1)
    reviewerId: "on-call-lead",
    reviewNotes: "Matches the outage log.",
    releaseId: "2026-09-25",
    metadata: { ticket: "outage-review" }
  });
  await store.promote(v1.id); // (2)

  const tuesday = [...monday, ...(await routerTrace())];
  const v2 = await store.save({
    recommendation: createModelRouteOptimizationRecommendation(tuesday)
  });
  const latest = await store.latest({ routerId: "support-model" }); // (3)
  await store.promote(v2.id, { reviewerId: "on-call-lead" }); // (4)

  const lines = [`after saving v2:    latest is v${latest?.version} (${latest?.status})`];
  for (const r of await store.list()) {
    const notes = r.reviewNotes ?? "none";
    lines.push(`v${r.version}: ${r.status}, reviewer ${r.reviewerId}, notes ${notes}`);
  }
  for (const line of lines) console.log(line);
  return { store, v1, v2 };
}

if (process.argv[1] === import.meta.filename) await main();
