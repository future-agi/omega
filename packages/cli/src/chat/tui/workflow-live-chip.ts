import type { ChatBackgroundWorkflowRunRef } from "../background-workflow-ref.js";
import type { ChatWorkflowStatus } from "../workflow-route-status.js";
import { workflowLaneApprovalLabel } from "../workflow-lane-approval-label.js";
import { workflowLaneSettledSteps } from "../workflow-lane-progress.js";
import type { TuiWorkflowReceiptChipTone } from "./workflow-receipt-chip.js";

export interface TuiWorkflowLiveChip {
  readonly label: string;
  readonly tone: TuiWorkflowReceiptChipTone;
}

/**
 * The live "what is this turn doing" chip. Plain mechanism words only — route taxonomy
 * (elastic/fixed/task-tree), tool ids, and classifier signal counts are dispatcher internals and
 * never reach this label. Detail stays inspectable via `/route last --json`.
 */
export function workflowLiveHudChip(status: ChatWorkflowStatus): TuiWorkflowLiveChip {
  if (status.mode === "direct") {
    return {
      label: "answering",
      tone: "muted",
    };
  }
  if (status.mode === "society") {
    return {
      label: "agents working",
      tone: "highlight",
    };
  }
  return {
    label: "planning tasks",
    tone: "highlight",
  };
}

/**
 * The chip for a saved-workflow background run: step counts while it runs, a warning while it waits
 * for an approval or a reply, and the failed step when it fails. Use the display masker for raw
 * approval IDs; without it, approval IDs should be pre-masked.
 */
export function workflowLaneProgressChip(
  ref: Pick<ChatBackgroundWorkflowRunRef, "phase" | "progress" | "approvals">,
  displayApprovalText?: (value: string) => string
): TuiWorkflowLiveChip {
  const steps = ref.progress?.steps ?? [];
  const counted = steps.length > 0 ? ` ${workflowLaneSettledSteps(steps)}/${steps.length} steps` : "";
  if (ref.phase === "failed") {
    const failed = steps.find((step) => step.state === "failed");
    return {
      label: failed !== undefined ? `workflow failed at ${chipText(failed.label ?? failed.nodeId)}` : "workflow failed",
      tone: "warn",
    };
  }
  if (ref.phase === "waiting") {
    const approval = ref.approvals?.[0];
    if (approval !== undefined) {
      const prefix = "waiting for approval: ";
      return { label: prefix + workflowLaneApprovalLabel(approval, displayApprovalText, 60 - prefix.length), tone: "warn" };
    }
    const waiting = steps.find((step) => step.state === "waiting");
    return {
      label: waiting !== undefined ? `waiting for input: ${chipText(waiting.label ?? waiting.nodeId)}` : "workflow waiting",
      tone: "warn",
    };
  }
  if (ref.phase === "succeeded") {
    return { label: `workflow done${counted}`, tone: "muted" };
  }
  return { label: counted.length > 0 ? `workflow${counted}` : "workflow running", tone: "highlight" };
}

function chipText(value: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}
