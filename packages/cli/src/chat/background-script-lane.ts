/**
 * The origin of a lane started by an orchestration script: which run and which journaled step it answers. It rides
 * the background task record (and its saved form), so `/tasks` can show the run a lane belongs to and a relaunch of
 * the run can adopt a lane that is still running instead of launching the step twice.
 */
import { ownCopy, regExpTest } from "../own-fields.js";

export const CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL = "omega-chat-orchestration-script-lane/v0";
export const AGENT_DEFINITION_CHANGED = "agent_definition_changed";
export const SCRIPT_NOT_APPROVED = "script_not_approved";
export const SCRIPT_PERMISSION_APPROVAL_MESSAGE = "The current permission mode requires card approval for this script.";

export type ScriptLaneRefusalReason = typeof AGENT_DEFINITION_CHANGED | typeof SCRIPT_NOT_APPROVED;

export class ScriptPermissionApprovalRequiredError extends Error {
  readonly retryable = false;

  constructor() {
    super(SCRIPT_PERMISSION_APPROVAL_MESSAGE);
  }
}

// Journal identities from orchestration-script-journal.ts. Keep the record parser independent of journal IO.
const RUN_ID = /^osr-[a-z2-7]{16}$/u;
const STEP_ID = /^agent\/[a-f0-9]{32}\/(?:0|[1-9][0-9]{0,15})$/u;
// The v0 lane label bound mirrors orchestration-script-limits.ts without loading the tool runtime.
const MAX_LABEL_CHARS = 256;

export interface ChatBackgroundScriptLaneRef {
  readonly protocol: typeof CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL;
  /** The run id, `osr-<16 base32 characters>`. */
  readonly runId: string;
  /** The journal step id the lane answers. */
  readonly stepId: string;
  /** The script's `label` option for this call, if any (data; render it escaped). */
  readonly label?: string;
}

/** Validates and copies the lane identity stored in a background task record. */
export function parseBackgroundScriptLaneRef(input: unknown): ChatBackgroundScriptLaneRef | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const { protocol, runId, stepId, label } = ownCopy(input) as Record<string, unknown>;
  if (protocol !== CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL ||
    typeof runId !== "string" || !regExpTest(RUN_ID, runId) ||
    typeof stepId !== "string" || !regExpTest(STEP_ID, stepId)) return undefined;
  return {
    protocol,
    runId,
    stepId,
    ...(typeof label === "string" && label.length <= MAX_LABEL_CHARS ? { label } : {})
  };
}
