/**
 * F10 — the settled footer must reflect how the turn's task tree actually ended.
 *
 * Measured on gpt-6-luna: a one-line fix was forced through run_task_tree, the drive failed with
 * coordinator_blocked, the model then fixed the bug itself, and the finished turn still showed
 * "in progress · /task-tree --json". Core marks every non-throwing tool call `ok`, so the receipt
 * never saw the tool's own `ok:false`; and every stop reason carries next actions, so any tree read
 * as "in progress". Receipts here go through the REAL builder from tool-result shaped fixtures.
 */
import { describe, expect, it } from "vitest";
import { buildChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import { decideOrganismWorkflowChoice } from "../organism-workflow-choice.js";
import { taskTreeBackgroundContinuationHint } from "../task-tree-continuation-hint.js";
import { taskTreeStatusExecutionCapabilities } from "../task-tree-status-tool.js";
import { workflowReceiptHudChip, workflowReceiptSettledLine } from "./workflow-receipt-chip.js";

function receiptFor(content: Record<string, unknown>) {
  return buildChatWorkflowTurnReceipt({
    choice: decideOrganismWorkflowChoice({ text: "the test in this repo fails. run it, find the bug, fix it" }),
    route: { routeMode: "organism", source: "operator" },
    run: { toolResults: [{ id: "call-1", name: "run_task_tree", ok: true, content }] as never },
  });
}

describe("settled footer after a task-tree turn", () => {
  it("reports a drive that failed as failed, not in progress (the measured luna run)", () => {
    const receipt = receiptFor({
      ok: false,
      mode: "run",
      phase: "drive",
      stopReason: "drive_step_failed",
      drive: { ok: false, stopReason: "step_failed", complete: false, finalStatus: { complete: false } },
      nextActions: [
        "The direct node did not complete. Inspect its blocked decision.",
        "The latest drive step failed; inspect drive.steps[last].result before retrying.",
      ],
    });

    expect(receipt.execution.taskTree.ok).toBe(false);
    const chip = workflowReceiptHudChip(receipt);
    expect(chip.label).not.toContain("in progress");
    expect(chip.label).toContain("failed");
    const line = workflowReceiptSettledLine(receipt);
    expect(line?.label).not.toContain("in progress");
    expect(line?.tone).toBe("warn");
  });

  it("does not leave a pending footer when the planner chose the direct path", () => {
    const receipt = receiptFor({
      ok: true,
      mode: "run",
      phase: "single",
      stopReason: "single_path",
      nextActions: [
        "Workstreams: roadmap/component, memory, runtime/framework.",
        "Planner chose the direct path; answer directly or use the specific Omega tool required by the task.",
      ],
    });

    const chip = workflowReceiptHudChip(receipt);
    expect(chip.label).toBe("done · answered directly");
    expect(chip.tone).toBe("muted");
    // Nothing ran beyond the direct answer, so no line claims planned tasks finished or pending.
    expect(workflowReceiptSettledLine(receipt)).toBeUndefined();
  });

  it("does not reopen a finished tree because this session lacks some lane tools", () => {
    const executionCapabilities = taskTreeStatusExecutionCapabilities([]).json;
    const complete = receiptFor({
      ok: true,
      mode: "run",
      phase: "drive",
      stopReason: "drive_complete",
      executionCapabilities,
      drive: { ok: true, stopReason: "complete", complete: true, finalStatus: { complete: true } },
      nextActions: ["All task-tree nodes have done evidence; inspect artifacts before composing the final answer."],
    });
    expect(complete.execution.taskTree.executionCapabilities?.threeLaneToolsReady).toBe(false);
    expect(workflowReceiptHudChip(complete).label).not.toMatch(/^in progress/u);
    expect(workflowReceiptSettledLine(complete)?.label).toContain("finished");

    const single = receiptFor({ ok: true, mode: "run", phase: "single", stopReason: "single_path", executionCapabilities });
    expect(workflowReceiptHudChip(single).label).toBe("done · answered directly");
  });

  it("says blocked, not in progress, when the drive stopped on blocked nodes", () => {
    const receipt = receiptFor({
      ok: true,
      mode: "run",
      phase: "drive",
      stopReason: "drive_blocked",
      drive: { ok: true, stopReason: "blocked", complete: false, finalStatus: { complete: false } },
      nextActions: ["Inspect blocked nodes and failed/stale/cancelled evidence before retrying the dependent path."],
    });

    const chip = workflowReceiptHudChip(receipt);
    expect(chip.label).toBe("blocked · /task-tree --json");
    expect(workflowReceiptSettledLine(receipt)?.label).toMatch(/^the plan is blocked · /u);
  });

  it("keeps in progress for lanes that are genuinely still running", () => {
    const receipt = receiptFor({
      ok: true,
      mode: "run",
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      continuationHint: taskTreeBackgroundContinuationHint({ route: "auto", waitMs: 1500, maxSteps: 6 }),
      nextActions: ["Call drive_task_tree with latest:true after running lanes finish."],
    });

    expect(workflowReceiptHudChip(receipt).label)
      .toBe("in progress · /task-tree drive --route auto --wait-ms 1500 --max-steps 6");
  });
});
