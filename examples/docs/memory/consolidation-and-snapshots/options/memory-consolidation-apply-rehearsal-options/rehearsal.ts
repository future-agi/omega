// MemoryConsolidationApplyRehearsalOptions: a rehearsal is ready only with eval evidence, evidence
// of the dry run, and every action rehearsed. Each requirement can be switched off.
import { createMemoryConsolidationReceipt, rehearseMemoryConsolidationApply } from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

export async function main() {
  const { plan } = await duplicateStore();
  const receipt = createMemoryConsolidationReceipt(plan, { reviewStatus: "approved" });
  const everyAction = receipt.actions.map((action) => action.id);
  const status = (options = {}) => rehearseMemoryConsolidationApply(receipt, options).status;
  const full = {
    evalEvidenceRefs: ["eval:recall-2026-09-25"], // (1)
    rehearsalEvidenceRefs: ["dry-run:2026-09-25"],
    rehearsedActionIds: everyAction
  };
  return {
    nothing: status(), // (2)
    full: status(full),
    oneActionMissing: status({ ...full, rehearsedActionIds: everyAction.slice(1) }),
    coverageOff: status({ ...full, rehearsedActionIds: [], requireActionRehearsal: false }), // (3)
    allOff: status({
      requireEvalEvidence: false,
      requireRehearsalEvidence: false,
      requireActionRehearsal: false
    })
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
