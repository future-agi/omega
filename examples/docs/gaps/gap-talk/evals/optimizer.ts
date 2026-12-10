// Production "Communication evals", a communication profile in the workflow optimizer: two versions
// of a support workflow are scored with the profile's checks added to the eval suite; the one that
// passes is selected, and its profile becomes a versioned policy record in a file store.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileWorkflowCommunicationPolicyStore, WorkflowOptimizer, agentStep, createOmega,
  createProviderFromModel, defineWorkflow, inputStep, outputStep,
  planWorkflowCommunicationPolicyPromotion
} from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const drafter = { id: "drafter", name: "Drafter", instructions: "Draft a reply.", model };
  const reviewer = { id: "reviewer", name: "Reviewer", instructions: "Tighten the draft.", model };
  const direct = defineWorkflow({
    id: "reply-direct", name: "Reply directly",
    steps: [inputStep(), agentStep("draft", drafter), outputStep()]
  });
  const reviewed = defineWorkflow({
    id: "reply-reviewed", name: "Reply after review",
    steps: [inputStep(), agentStep("draft", drafter), agentStep("review", reviewer), outputStep()]
  });

  const optimizer = new WorkflowOptimizer({
    candidates: [ // (1)
      { id: "direct", workflow: direct.workflow, agents: [drafter] },
      { id: "reviewed", workflow: reviewed.workflow, agents: [drafter, reviewer] }
    ],
    evalSuites: [{ id: "late-parcel", cases: [{ id: "late", input: "My parcel is late." }] }],
    communicationProfile: { id: "support-reply", minMessages: 3 }, // (2)
    runtimeFactory: () => createOmega({ providers: [createProviderFromModel(model)] }).runtime
  });
  const optimized = await optimizer.run();
  for (const candidate of optimized.candidates) {
    const { candidate: { id }, score, passed } = candidate;
    console.log(`${id}: score ${score.toFixed(2)}, passed ${passed}`);
  }

  const plan = planWorkflowCommunicationPolicyPromotion({ // (3)
    workflowOptimizationResult: optimized, releaseId: "support-2.4", reviewerId: "support-lead"
  });
  if (!plan.ready || plan.createInput === undefined) throw new Error(plan.reasons.join("; "));
  const store = new FileWorkflowCommunicationPolicyStore( // (4)
    join(mkdtempSync(join(tmpdir(), "omega-policies-")), "policies.json")
  );
  const first = await store.save(plan.createInput);
  const stricter = await store.save({ // (5)
    policyId: "support-reply", profile: { id: "support-reply", minMessages: 4 }
  });
  await store.retire(first.id, { reviewNotes: "superseded by v2" });
  const live = await store.latest({
    policyId: "support-reply", statuses: ["accepted", "promoted"]
  });

  console.log(`selected: ${optimized.selected.candidate.id} (accepted ${optimized.accepted})`);
  console.log(`policy v${first.version}: ${first.status}, release ${first.releaseId}`);
  const previous = stricter.previousVersionId;
  console.log(`policy v${stricter.version}: ${stricter.status}, previous ${previous}`);
  const v1Now = (await store.get(first.id))?.status;
  console.log(`live policy: ${live?.id ?? "none"}; v1 is now ${v1Now}`);
  return { optimized, first, stricter, live, store };
}

if (process.argv[1] === import.meta.filename) await main();
