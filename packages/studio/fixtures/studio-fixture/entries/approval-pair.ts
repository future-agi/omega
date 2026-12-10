// Omega Studio fixture entry `approval-pair` (one file per entry in the Studio fixture project).
//
//   input -> refund   (approval: "Refund over $100 needs a person.")   -> settle (tool step: settle_order) -> final
//         -> discount (approval: "Discount over 20% needs a person.") ->
//
// Both approvals wait in the same step, so a run waits on two decisions at once and each is decided on its own.
// `settle_order` settles once both are approved and fails with the reviewer's reason when either was rejected,
// so a rejected run fails with that reason. No model is involved: the run is deterministic, `settle_order`
// is a fixture that moves no money, and nothing leaves the machine.
import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, workflowEdge } from "@omega/core";

export const REFUND_REASON = "Refund over $100 needs a person.";
export const DISCOUNT_REASON = "Discount over 20% needs a person.";

interface Decision { readonly approvalId?: string; readonly approved?: boolean; readonly reason?: string }

/** Deterministic: settles when every decision approved, else fails with the first rejection's reason. */
export const settleOrder = tool({
  name: "settle_order",
  description: "Settle the order once its approvals are decided (a fixture: no money moves).",
  inputSchema: { type: "object", additionalProperties: true },
  execute: async ({ inputs }: { inputs?: readonly Decision[] }) => {
    const decisions = inputs ?? [];
    const rejected = decisions.find((decision) => decision.approved === false);
    if (rejected !== undefined) throw new Error(`Rejected ${rejected.approvalId ?? "an approval"}: ${rejected.reason ?? "no reason given"}`);
    return { settled: true, approvals: decisions.map((decision) => decision.approvalId ?? "") };
  }
});

export const workflow = defineWorkflow({
  id: "approval-pair",
  name: "Approval pair",
  steps: [
    inputStep("input"),
    approvalStep("refund", { label: "Refund", approvalId: "refund", reason: REFUND_REASON }),
    approvalStep("discount", { label: "Discount", approvalId: "discount", reason: DISCOUNT_REASON }),
    toolStep("settle", settleOrder, { config: { joinInput: "array" } }),
    outputStep("final")
  ],
  edges: [
    workflowEdge("input", "refund"),
    workflowEdge("input", "discount"),
    workflowEdge("refund", "settle"),
    workflowEdge("discount", "settle"),
    workflowEdge("settle", "final")
  ]
});

export const app = createOmega({ trace: new InMemoryTraceSink() });
