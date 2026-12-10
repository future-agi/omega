// MemoryConsolidationUndoRehearsalOptions: prove a consolidation can be undone, before or after it
// is applied. Rehearsal evidence is required by default; the applied result and release evidence
// only when you ask for them.
import { createMemoryConsolidationReceipt, rehearseMemoryConsolidationUndo } from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

export async function main() {
  const { plan } = await duplicateStore();
  const receipt = createMemoryConsolidationReceipt(plan, { reviewStatus: "approved" });
  const status = (options = {}) => rehearseMemoryConsolidationUndo(receipt, options).status;
  const evidence = { rehearsalEvidenceRefs: ["undo-drill:2026-09-25"] };
  return {
    noEvidence: status(), // (1)
    beforeApply: status(evidence),
    needsApplied: status({ ...evidence, requireAppliedResult: true }), // (2)
    needsRelease: status({ ...evidence, requireReleaseEvidence: true }),
    withRelease: status({
      ...evidence,
      requireReleaseEvidence: true,
      releaseId: "2026.09.25", // (3)
      releaseEvidenceRefs: ["release:2026.09.25"]
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
