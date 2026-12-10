// Production "Communication evals", policy records without a store: create versions, see an
// unchanged save deduplicated, review one, and plan a record from a profile alone.
import {
  createWorkflowCommunicationPolicyRecord, planWorkflowCommunicationPolicyMaterialization,
  reviewWorkflowCommunicationPolicyRecord, selectWorkflowCommunicationPolicyRecord
} from "@omega/core";

export async function main() {
  const v1 = createWorkflowCommunicationPolicyRecord({ // (1)
    policyId: "handoff-rules", workflowId: "support", ownerId: "support-lead",
    profile: { id: "handoff-rules", requiredMessageIntents: ["handoff"], maxFanout: 3 }
  });
  const same = createWorkflowCommunicationPolicyRecord({ // (2)
    policyId: "handoff-rules", profile: v1.profile
  }, [v1]);
  const v2 = createWorkflowCommunicationPolicyRecord({
    policyId: "handoff-rules", profile: { ...v1.profile, maxFanout: 2 }, tags: ["tighter"]
  }, [v1]);
  const reviewed = reviewWorkflowCommunicationPolicyRecord(v2, { // (3)
    status: "accepted", reviewerId: "platform-lead", reviewNotes: "fan-out 2 is enough"
  });
  const current = selectWorkflowCommunicationPolicyRecord([v1, reviewed], { // (4)
    policyId: "handoff-rules", status: "accepted"
  });
  const fromProfile = planWorkflowCommunicationPolicyMaterialization({ // (5)
    profile: { id: "billing-comms", minContextLeases: 1 }, releaseId: "billing-1.9"
  });
  const nothing = planWorkflowCommunicationPolicyMaterialization({});

  const deduped = same.id === v1.id;
  console.log(`v1: version ${v1.version}, ${v1.status}; unchanged save returns v1: ${deduped}`);
  console.log(`v2: version ${v2.version}, previous is v1: ${v2.previousVersionId === v1.id}`);
  const by = reviewed.reviewerId;
  console.log(`reviewed: ${reviewed.status} by ${by}; current: v${current?.version}`);
  console.log(`from a profile: ready ${fromProfile.ready}, ${fromProfile.source}, ` +
    `status ${fromProfile.createInput?.status}`);
  console.log(`from nothing: ${nothing.reasons.join("; ")}`);
  return { v1, v2, reviewed, current, fromProfile, nothing };
}

if (process.argv[1] === import.meta.filename) await main();
