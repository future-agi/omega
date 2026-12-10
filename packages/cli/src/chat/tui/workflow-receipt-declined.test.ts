/**
 * OMEGA-QA-038 / OMEGA-QA-047 — a refused or failed run must never render as a finished one.
 *
 * 038: the receipt recorded `run_task_tree ok=false` with `Declined: high-risk tool request not
 * confirmed`, and the TUI repeatedly rendered `planned tasks finished`. 047: a fan-out whose lanes
 * all failed rendered `9 agents finished`. Both came from renderers that keyed on "did this run at
 * all" rather than on the outcome.
 *
 * The receipt is built through the REAL builder from a `rejectedToolResult`-shaped tool result, so
 * these tests fail if either the decline detection or the rendering regresses.
 */
import { describe, expect, it } from "vitest";
import { buildChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import { decideOrganismWorkflowChoice } from "../organism-workflow-choice.js";
import { workflowReceiptHudChip, workflowReceiptSettledLine } from "./workflow-receipt-chip.js";

const DECLINE_REASON = "Declined: high-risk tool request not confirmed (destructive_tool).";

/** The exact shape core's `rejectedToolResult` produces for a refused approval. */
function rejectedTaskTreeResult() {
  return {
    id: "call-1",
    name: "run_task_tree" as const,
    ok: false,
    content: { approval: "rejected", reason: DECLINE_REASON },
    error: DECLINE_REASON,
    metadata: { approval: { required: true, approved: false, reviewerId: "operator" } },
  };
}

function receiptFor(toolResults: readonly unknown[]) {
  return buildChatWorkflowTurnReceipt({
    choice: decideOrganismWorkflowChoice({ text: "review the release posture across the repo" }),
    route: { routeMode: "organism", source: "operator" },
    run: { toolResults: toolResults as never },
  });
}

describe("a declined task tree", () => {
  it("is recorded as declined in the receipt", () => {
    const receipt = receiptFor([rejectedTaskTreeResult()]);
    expect(receipt.execution.taskTree.toolCalled).toBe(true);
    expect(receipt.execution.taskTree.ok).toBe(false);
    expect(receipt.execution.taskTree.declined).toBe(true);
  });

  it("never renders as finished, in the chip or the settled line", () => {
    const receipt = receiptFor([rejectedTaskTreeResult()]);
    const chip = workflowReceiptHudChip(receipt);
    expect(chip.label).toContain("declined");
    expect(chip.label).not.toContain("done");
    expect(chip.tone).toBe("warn");

    const line = workflowReceiptSettledLine(receipt);
    expect(line).toBeDefined();
    expect(line?.label.toLowerCase()).toContain("declined");
    expect(line?.label).not.toContain("finished");
    expect(line?.tone).toBe("warn");
  });

  it("distinguishes a decline from an ordinary failure", () => {
    const failed = receiptFor([{
      id: "call-1",
      name: "run_task_tree",
      ok: false,
      content: { error: "the plan blew up" },
      error: "the plan blew up",
    }]);
    expect(failed.execution.taskTree.declined).toBeUndefined();
    const chip = workflowReceiptHudChip(failed);
    expect(chip.label).toContain("failed");
    expect(chip.label).not.toContain("declined");
    expect(workflowReceiptSettledLine(failed)?.label).not.toContain("finished");
  });

  it("leaves a successful task tree reporting success", () => {
    const ok = receiptFor([{
      id: "call-1",
      name: "run_task_tree",
      ok: true,
      content: { phase: "complete", finalStatus: { complete: true } },
    }]);
    expect(ok.execution.taskTree.declined).toBeUndefined();
    expect(workflowReceiptSettledLine(ok)?.label).toContain("finished");
  });
});
