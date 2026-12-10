// Delegated work, the patch release gate: a state machine a patch moves through from captured to
// consolidated. Each transition names the receipt behind it; an illegal step throws, a rejection
// is final, and consolidation refuses while a required stage is missing.
import {
  OmegaCodeWorkerPatchReleaseGateTransitionError,
  enqueueCodeWorkerPatchMerge,
  enqueueCodeWorkerPatchReview,
  openCodeWorkerPatchReleaseGate,
  recordCodeWorkerPatchConsolidation,
  recordCodeWorkerPatchMerge,
  recordCodeWorkerPatchReviewOutcome
} from "@omega/core";

const refused = (step: () => unknown) => {
  try {
    step();
    return "allowed";
  } catch (error) {
    if (!(error instanceof OmegaCodeWorkerPatchReleaseGateTransitionError)) throw error;
    return `refused ${error.kind} from ${error.from}`;
  }
};

export async function main() {
  const policy = { reviewRequired: true, mergeRequired: true, restCycleRequired: true };
  let gate = openCodeWorkerPatchReleaseGate({
    patchRef: "omega://worker-patch-captures/patch-discount",
    policy
  });
  console.log(`opened: ${gate.stage}; required: ${gate.requiredStages.join(", ")}`);
  gate = enqueueCodeWorkerPatchReview(gate);
  gate = recordCodeWorkerPatchReviewOutcome(gate, { approved: true, receiptRef: "code-review-1" });
  gate = enqueueCodeWorkerPatchMerge(gate);
  const early = gate;
  console.log(`consolidate while merge is pending: ${refused(() => // (1)
    recordCodeWorkerPatchConsolidation(early, { receiptRef: "rest-1" }))}`);
  gate = recordCodeWorkerPatchMerge(gate, { receiptRef: "merge-1" });
  gate = recordCodeWorkerPatchConsolidation(gate, { receiptRef: "rest-1" });
  console.log(`path: ${gate.history.map((step) => step.to).join(" -> ")}`);
  console.log(`receipts: ${gate.history.flatMap((step) => step.receiptRef ?? []).join(", ")}`);

  const rejected = recordCodeWorkerPatchReviewOutcome( // (2)
    openCodeWorkerPatchReleaseGate({ patchRef: "omega://worker-patch-captures/patch-2", policy }),
    { approved: false, note: "no test covers the discount" }
  );
  console.log(`rejected: ${rejected.stage} (${rejected.blockedReason})`);
  console.log(`merge after rejection: ${refused(() => recordCodeWorkerPatchMerge(rejected))}`);
  return { gate, rejected };
}

if (process.argv[1] === import.meta.filename) await main();
