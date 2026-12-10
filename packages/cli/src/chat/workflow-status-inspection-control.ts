import type { Message } from "@omega/core";
import { hasAny } from "./organism-workflow-choice/patterns.js";

export const CHAT_WORKFLOW_STATUS_INSPECTION_PROTOCOL = "omega-chat-workflow-status-inspection/v0" as const;
export const CHAT_WORKFLOW_STATUS_INSPECTION_PREFIX = "OMEGA_WORKFLOW_STATUS_INSPECTION " as const;

export interface ChatWorkflowStatusInspectionControl {
  readonly protocol: typeof CHAT_WORKFLOW_STATUS_INSPECTION_PROTOCOL;
  readonly intent: "status_inspection";
  readonly focus: "progress" | "failure_diagnosis";
  readonly suggestedTools: readonly string[];
  readonly startNewWork: false;
}

export interface ChatWorkflowStatusInspectionControlMessage {
  readonly role: "developer";
  readonly content: string;
}

export function isWorkflowStatusInspectionRequest(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  if (isSubstantiveInventoryOrDeliverableRequest(normalized)) {
    return false;
  }
  const asksStatus = hasAny(
    normalized,
    /\b(progress|status|update|running|current(?:ly)?|wait|pause|issue|failure|failed|taking time|parser|new thing|did (?:we|you) run|did (?:we|you) complete|did (?:we|you) finish|what(?:'s| is) .*done|what(?:'s| is) .*complete)\b/iu,
  );
  const referencesWork = hasAny(
    normalized,
    /\b(work|task|tasks|run|running|benchmark|bench|parser|failure|issue|roadmap|terminal|current|progress|complete(?:d)?|done|queue|background)\b/iu,
  );
  return asksStatus && referencesWork;
}

function isSubstantiveInventoryOrDeliverableRequest(text: string): boolean {
  const asksToProduceOrInspect = hasAny(
    text,
    /\b(study|explore|inspect|read|check|audit|map|inventory|catalog|give|create|write|draft|implement|wire|fix|build|refactor)\b/iu,
  );
  if (!asksToProduceOrInspect) {
    return false;
  }
  const asksCurrentStatus = hasAny(
    text,
    /\b(did (?:we|you)|what(?:'s| is) the progress|progress|status|current(?:ly)?|running|wait|pause|taking time|issue happening|new thing)\b/iu,
  );
  return !asksCurrentStatus;
}

export function isWorkflowStatusOnlyRequest(text: string): boolean {
  if (!isWorkflowStatusInspectionRequest(text)) {
    return false;
  }
  const normalized = text.trim().toLowerCase();
  return !explicitlyRequestsNewWork(normalized);
}

function explicitlyRequestsNewWork(text: string): boolean {
  return [
    /(?:^|[.!?;]\s*)(?:please\s+)?(?:start|begin|implement|build|wire|add|edit|change|create|refactor|split|merge|fix)\b/iu,
    /\b(?:then|please|next|also|now)\s+(?:start|begin|implement|build|wire|add|edit|change|create|refactor|split|merge|fix)\b/iu,
    /\b(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:start|begin|implement|build|wire|add|edit|change|create|refactor|split|merge|fix)\b/iu,
    /\b(?:let(?:'s| us)|(?:you|we)\s+(?:should|must|need to))\s+(?:start|begin|implement|build|wire|add|edit|change|create|refactor|split|merge|fix)\b/iu,
    /\b(?:continue working|keep working|go ahead and\s+(?:start|begin|implement|build|wire|add|edit|change|create|refactor|split|merge|fix))\b/iu,
    /\b(?:status|progress|update|inspect(?:ion)?)\b[^.!?;]{0,120}(?:,\s*(?:then\s+)?|\band\s+(?:then\s+)?)(?:please\s+)?(?:start|begin|implement|build|wire|add|edit|change|create|refactor|split|merge|fix)\b/iu,
  ].some((pattern) => hasAny(text, pattern));
}

export function workflowStatusInspectionFocus(text: string): ChatWorkflowStatusInspectionControl["focus"] {
  const normalized = text.trim().toLowerCase();
  return hasAny(
    normalized,
    /\b(failure|failed|failing|issue|error|solve|parser|taking time|stuck|blocked|timeout|timed out)\b/iu,
  )
    ? "failure_diagnosis"
    : "progress";
}

export function chatWorkflowStatusInspectionControlMessage(text: string): ChatWorkflowStatusInspectionControlMessage | undefined {
  if (!isWorkflowStatusOnlyRequest(text)) {
    return undefined;
  }
  const focus = workflowStatusInspectionFocus(text);
  const control: ChatWorkflowStatusInspectionControl = {
    protocol: CHAT_WORKFLOW_STATUS_INSPECTION_PROTOCOL,
    intent: "status_inspection",
    focus,
    suggestedTools: [
      "workflow_status",
      "inspect_background_tasks",
      "inspect_task_tree",
      "task_tree_receipts",
    ],
    startNewWork: false,
  };
  return {
    role: "developer",
    content: [
      `${CHAT_WORKFLOW_STATUS_INSPECTION_PREFIX}${JSON.stringify(control)}`,
      "",
      "Omega workflow status inspection: treat this as a read-only progress/status/pause turn, not a request to start new work.",
      "Use workflow_status first when available; use inspect_background_tasks for active background lanes; use inspect_task_tree or task_tree_receipts for durable task-tree progress.",
      focus === "failure_diagnosis"
        ? "Failure diagnosis focus: determine from receipts whether the run is still active, failed, blocked, or waiting; explain the likely fix/wait decision from evidence before proposing next work."
        : "Progress focus: summarize what is done, running, waiting, blocked, or missing from receipts before deciding whether more work is needed.",
      "Answer from receipts and current state. Do not call run_task_tree, start_background_task, drive_task_tree, schedule_task, or re-plan unless the user explicitly asks to continue or start work after status is inspected.",
    ].join("\n"),
  };
}

export function parseChatWorkflowStatusInspectionControl(content: string): ChatWorkflowStatusInspectionControl | undefined {
  const line = content.split(/\r?\n/).find((part) => part.startsWith(CHAT_WORKFLOW_STATUS_INSPECTION_PREFIX));
  if (line === undefined) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(line.slice(CHAT_WORKFLOW_STATUS_INSPECTION_PREFIX.length)) as Partial<ChatWorkflowStatusInspectionControl>;
    if (
      parsed.protocol !== CHAT_WORKFLOW_STATUS_INSPECTION_PROTOCOL ||
      parsed.intent !== "status_inspection" ||
      (parsed.focus !== "progress" && parsed.focus !== "failure_diagnosis") ||
      parsed.startNewWork !== false ||
      !Array.isArray(parsed.suggestedTools)
    ) {
      return undefined;
    }
    return {
      protocol: CHAT_WORKFLOW_STATUS_INSPECTION_PROTOCOL,
      intent: "status_inspection",
      focus: parsed.focus,
      suggestedTools: parsed.suggestedTools.filter((tool): tool is string => typeof tool === "string"),
      startNewWork: false,
    };
  } catch {
    return undefined;
  }
}

export function hasChatWorkflowStatusInspectionControl(history: readonly Message[]): boolean {
  return history.some((message) =>
    message.role === "developer" &&
    parseChatWorkflowStatusInspectionControl(String(message.content)) !== undefined
  );
}
