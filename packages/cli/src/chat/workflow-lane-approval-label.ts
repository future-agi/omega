import { workflowApprovalTerminalText } from "./terminal-text-sanitizer.js";

/** Raw IDs need the workflow display masker at the I/O boundary; pre-masked IDs only need terminal escaping. */
export function workflowLaneApprovalLabel(
  approval: { readonly approvalId: string; readonly nodeId: string },
  displayText: (value: string) => string = workflowApprovalTerminalText,
  maxLength = Infinity
): string {
  const id = displayText(approval.approvalId);
  if (id.length >= maxLength || approval.approvalId === approval.nodeId) return clip(id, maxLength);
  const suffix = " (step ";
  const stepBudget = maxLength - id.length - suffix.length - 1;
  return stepBudget > 1 ? `${id}${suffix}${clip(displayText(approval.nodeId), stepBudget)})` : id;
}

function clip(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const end = maxLength - 1;
  const last = text.charCodeAt(end - 1);
  const splitsSurrogatePair = last >= 0xd800 && last <= 0xdbff;
  return `${text.slice(0, splitsSurrogatePair ? end - 1 : end)}…`;
}

export function workflowLaneApprovalCommand(taskId: string, count: number): string {
  return `/workflow-approve ${taskId}${count > 1 ? " --approval <id>" : ""} [--reject --reason <why>]`;
}
