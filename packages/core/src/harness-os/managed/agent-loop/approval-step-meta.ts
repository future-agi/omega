import { UNNAMED_REVIEWER } from "../../../approval-follow-up.js";
import { ownField } from "../../../own-fields.js";
import type { JsonObject, ToolCall, ToolResult } from "../../../types.js";
import { managedToolCommand } from "./activity.js";

/**
 * The key of a step's `resultMeta` that says what a person decided about its call, when that is more than a plain yes:
 *
 * - `{ decision: "changed", asked, changedKeys, reviewerId? }`: the step's `command` ran, and it is not the one the model
 *   asked for. `asked` is that one, in the same bounded and redacted form as `command[1]`.
 * - `{ decision: "answered", ran: false, reviewerId? }`: a person answered in the call's place and nothing ran. The step
 *   keeps `status: "passed"` and `exitCode: 0`, as every call that got its result, so a reader has to look here.
 *
 * It is written from what the runtime recorded, never from what a tool returned: a tool's own value under this key is
 * dropped. `reviewerId` is absent when the host did not say who decided.
 */
export const APPROVAL_STEP_META_KEY = "omegaApproval";

const MAX_CHANGED_KEYS = 20;
const MAX_NAME_CHARS = 200;

/** What a person decided about this call, or `undefined` for a call that ran as the model asked, or was refused. */
export function approvalStepMeta(call: ToolCall, result: ToolResult): JsonObject | undefined {
  if (result.metadata === undefined) return undefined;
  const held = ownField(result.metadata, "approval");
  if (typeof held !== "object" || held === null || Array.isArray(held)) return undefined;
  const approval = held as JsonObject;
  const reviewerId = ownField(approval, "reviewerId");
  const who =
    typeof reviewerId === "string" && reviewerId.trim() !== "" && reviewerId !== UNNAMED_REVIEWER
      ? { reviewerId: reviewerId.slice(0, MAX_NAME_CHARS) }
      : {};
  if (ownField(result.metadata, "reviewerResponded") === true)
    return { decision: "answered", ran: false, ...who };
  // A guardrail that changed the arguments leaves this mark too, with no changed key: nobody changed that call.
  const keys = ownField(approval, "changedArgumentKeys");
  if (ownField(approval, "argumentsEdited") !== true || !Array.isArray(keys) || keys.length === 0)
    return undefined;
  return {
    decision: "changed",
    asked: managedToolCommand(call.name, call.arguments)[1],
    changedKeys: keys
      .filter((key): key is string => typeof key === "string")
      .slice(0, MAX_CHANGED_KEYS)
      .map((key) => key.slice(0, MAX_NAME_CHARS)),
    ...who,
  };
}

/** The tool's own descriptor with what a person decided. Without a decision it is the tool's, as it was. */
export function withApprovalStepMeta(
  toolMeta: JsonObject | undefined,
  decision: JsonObject | undefined,
): JsonObject | undefined {
  if (decision !== undefined) return { ...(toolMeta ?? {}), [APPROVAL_STEP_META_KEY]: decision };
  if (toolMeta === undefined || !Object.hasOwn(toolMeta, APPROVAL_STEP_META_KEY)) return toolMeta;
  const { [APPROVAL_STEP_META_KEY]: _claimed, ...rest } = toolMeta;
  return Object.keys(rest).length === 0 ? undefined : rest;
}
