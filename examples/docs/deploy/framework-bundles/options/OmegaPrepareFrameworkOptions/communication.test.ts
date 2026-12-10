// A communication profile becomes judges in the workflow's eval suite and the profile of its
// optimization plan. Its judge ids start with `<workflow id>-team-protocol.`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./communication.ts";

type Bundle = Awaited<ReturnType<typeof main>>["compact"];

function profileJudges(bundle: Bundle, workflowId: string): string[] {
  const suite = bundle.workflowEvalSuites.find((item) => item.id === `desk-${workflowId}-workflow-eval`);
  const prefix = `${workflowId}-team-protocol.`;
  return (suite?.judges ?? []).map((judge) => judge.id ?? "").filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length));
}

function planProfile(bundle: Bundle, workflowId: string): string | undefined {
  const plan = bundle.optimizationPlans.find((item) => item.id === `desk-${workflowId}-workflow-optimization`);
  return plan?.kind === "workflow" ? plan.communicationProfile?.id : undefined;
}

test("with no option, the team keeps the protocol it was defined with", async () => {
  const { teamsOwn } = await main();
  assert.ok(profileJudges(teamsOwn, "refund-team").includes("handoff_integrity"));
  assert.equal(planProfile(teamsOwn, "refund-team"), "refund-team-team-protocol");
});

test("communicationProfile applies to every workflow; workflowCommunicationProfiles overrides one", async () => {
  const { compact } = await main();
  assert.deepEqual(profileJudges(compact, "refund-team"), [
    "messages",
    "context_leases",
    "communication_policy",
    "communication_topology",
    "no_circular_delegation",
    "interaction_latency"
  ]);
  const review = profileJudges(compact, "review-team");
  for (const judge of ["deliberation", "dissent_capture", "society_quorum", "society_resolution"]) {
    assert.ok(review.includes(judge), `governed-deliberation adds ${judge}`);
  }
  assert.equal(planProfile(compact, "review-team"), "review-team-team-protocol");
});

test("communicationProfile: false removes the profile, the team's own included", async () => {
  const { none } = await main();
  assert.deepEqual(profileJudges(none, "refund-team"), []);
  assert.equal(planProfile(none, "refund-team"), undefined);
});
