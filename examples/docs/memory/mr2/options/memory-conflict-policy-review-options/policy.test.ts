import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./policy.ts";

const statuses = (policy: { gates: readonly { name: string; status: string }[] }) =>
  Object.fromEntries(policy.gates.map((gate) => [gate.name, gate.status]));

test("each option moves the gates it names, and only those", async (t) => {
  t.mock.method(console, "log", () => {});
  const { review, results, missing } = await main();
  assert.equal(review.stats.contradictions, 1);
  assert.equal(review.stats.largestCluster, 5);

  const defaults = results["defaults"]!;
  assert.equal(defaults.mode, "review");
  assert.equal(defaults.status, "review_required");
  assert.deepEqual(defaults.summary.maxOpenContradictions, 0);
  assert.deepEqual(defaults.summary.maxClusterSize, 4);
  assert.deepEqual(statuses(defaults), {
    no_missing_endpoints: "passed",
    contradiction_budget: "pending",
    high_risk_clusters_reviewed: "pending",
    cluster_size_budget: "pending"
  });

  // strict turns every pending gate into a failure.
  const strict = results["mode strict"]!;
  assert.equal(strict.status, "blocked");
  assert.equal(strict.risk, "critical");
  assert.equal(statuses(strict).contradiction_budget, "failed");

  assert.equal(statuses(results["maxOpenContradictions 1"]!).contradiction_budget, "passed");
  assert.equal(statuses(results["maxOpenContradictions 1"]!).high_risk_clusters_reviewed, "pending");
  assert.equal(statuses(results["maxClusterSize 5"]!).cluster_size_budget, "passed");

  // Reviewed clusters clear the high-risk and size gates; with the budget raised, the review passes.
  const reviewed = results["every cluster reviewed"]!;
  assert.equal(reviewed.status, "passed");
  assert.equal(reviewed.risk, "high");

  // reviewerId, reason and metadata are recorded and change the fingerprint, not the decision.
  const recorded = results["reviewer recorded"]!;
  assert.equal(recorded.status, defaults.status);
  assert.deepEqual(statuses(recorded), statuses(defaults));
  assert.equal(recorded.reviewerId, "dana");
  assert.equal(recorded.reason, "weekly");
  assert.deepEqual(recorded.metadata, { run: 7 });
  assert.notEqual(recorded.fingerprint, defaults.fingerprint);

  // A missing endpoint fails in review mode too, unless allowMissingEndpoints is set.
  assert.equal(missing["missing endpoint"].status, "blocked");
  assert.equal(statuses(missing["missing endpoint"]).no_missing_endpoints, "failed");
  assert.equal(statuses(missing["allowMissingEndpoints"]).no_missing_endpoints, "passed");
  assert.equal(missing["allowMissingEndpoints"].status, "review_required");
  assert.equal(missing["allowMissingEndpoints"].risk, "critical");
});
