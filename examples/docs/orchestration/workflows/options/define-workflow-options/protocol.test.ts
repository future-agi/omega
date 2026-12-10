// `protocol` wins over `communicationProfile`; the preset becomes a profile named after the
// workflow, stored under metadata.omega.framework next to your own metadata. Without either, the
// workflow carries no profile.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./protocol.ts";

test("protocol records a communication profile in the workflow metadata", async () => {
  const { reviewed, plain } = await main();
  const framework = (reviewed.workflow.metadata!.omega as { framework: Record<string, unknown> }).framework;
  assert.equal(framework.communicationProfileId, "reviewed-handoff-team-protocol");
  assert.equal((framework.communicationProfile as { minHandoffs: number }).minHandoffs, 1);
  assert.equal(reviewed.workflow.metadata!.team, "support");
  assert.equal(reviewed.communicationProfile!.id, "reviewed-handoff-team-protocol");
  assert.equal(plain.workflow.metadata, undefined);
  assert.equal(plain.communicationProfile, undefined);
});
