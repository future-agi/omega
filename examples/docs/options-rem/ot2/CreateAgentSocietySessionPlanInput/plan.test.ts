// The society supplies the members, dissent roles and decision rule; topicId picks the contributions
// and decisions; a remote peer with no trust evidence blocks the session until
// remotePeerTrustEvidenceRefs names some; phases picks the gates listed, not the checks run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./plan.ts";

test("what the plan's society, topic, trust evidence and phases change", async () => {
  const result = await main();
  assert.deepEqual(result.fromSociety, {
    required: ["agent:lead"],
    optional: ["agent:critic", "agent:vendor"],
    dissent: ["agent:critic"],
    rule: "majority"
  });
  assert.deepEqual(result.noTrustEvidence, {
    status: "blocked",
    gates: "deliberate passed, delegate skipped, commit skipped, dissent passed, decide passed, execute skipped, reconcile blocked, consolidate passed",
    issues: ["remote_peer_trust_evidence_missing"]
  });
  assert.deepEqual(result.trusted, {
    status: "ready",
    gates: "deliberate passed, delegate skipped, commit skipped, dissent passed, decide passed, execute skipped, reconcile passed, consolidate passed",
    issues: []
  });
  assert.deepEqual(result.twoPhases, {
    status: "blocked",
    gates: "deliberate passed, decide passed",
    issues: ["remote_peer_trust_evidence_missing"]
  }, "leaving out the reconcile phase hides its gate, not its blocker");
  assert.deepEqual(result.otherTopic, [
    "missing_deliberation",
    "required_member_absent",
    "missing_decision",
    "dissent_missing",
    "remote_peer_trust_evidence_missing",
    "missing_consolidation_plan"
  ]);
});
