/**
 * The two gates the runtime consults before a computer tool runs, both built from the controller's
 * one policy so they cannot disagree:
 *   - {@link createComputerUseApprovalHandler}: the runtime's `approveTool`. It approves what the
 *     policy allows, asks the policy's approver about what is at or above the threshold, and refuses
 *     the rest, including calls during a take-over and calls to tools it does not know. It notes each
 *     call it approved on the controller, so the tool does not ask the approver a second time; a call
 *     some other `approveTool` approved is not noted, and the tool asks the approver itself.
 *   - {@link createComputerUseAuthorizer}: a default-deny pre-action authorizer that lets only the
 *     controller's tools through, and only with a verdict other than `deny`.
 */
import {
  createDefaultDenyPreActionAuthorizer,
  type JsonObject,
  type OmegaPreActionAuthorizer,
  type ToolApprovalDecision,
  type ToolApprovalHandler
} from "@omega/core";

import type { ComputerUseController } from "./controller.js";
import { askComputerActionApprover } from "./policy.js";

/** The reviewer id the policy's own verdicts carry in the trace. */
export const COMPUTER_USE_POLICY_REVIEWER = "computer-use-policy";
/** The reviewer id an approver's answers carry in the trace. */
export const COMPUTER_USE_APPROVER_REVIEWER = "computer-use-approver";

/** The runtime approval handler for the controller's tools. */
export function createComputerUseApprovalHandler(controller: ComputerUseController): ToolApprovalHandler {
  return async (request): Promise<ToolApprovalDecision> => {
    const answer = await decide(controller, request.toolName, request.arguments);
    if (answer.approved) controller.noteApprovedCall(request.callId, request.toolName, request.arguments);
    else controller.recordRefusedCall(request.toolName, request.arguments, answer.reason ?? "refused");
    return answer;
  };
}

/** The policy's verdict on a call, asking the approver when the action is at or above the threshold. */
async function decide(controller: ComputerUseController, toolName: string, args: JsonObject): Promise<ToolApprovalDecision> {
  const decision = controller.decideToolCall(toolName, args);
  if (decision === undefined) {
    return { approved: false, reason: `'${toolName}' is not a computer-use tool`, reviewerId: COMPUTER_USE_POLICY_REVIEWER };
  }
  if (decision.verdict !== "ask" || decision.action === undefined) {
    return { approved: decision.verdict === "allow", reason: decision.reason, reviewerId: COMPUTER_USE_POLICY_REVIEWER };
  }
  const answer = await askComputerActionApprover(controller.policy, {
    action: decision.action,
    risk: decision.risk,
    tool: toolName,
    reason: decision.reason
  });
  return {
    approved: answer.approved,
    reason: answer.reason,
    reviewerId: controller.policy.approve === undefined ? COMPUTER_USE_POLICY_REVIEWER : COMPUTER_USE_APPROVER_REVIEWER,
    metadata: { risk: decision.risk }
  };
}

/** A default-deny pre-action authorizer for the controller's tools. */
export function createComputerUseAuthorizer(controller: ComputerUseController): OmegaPreActionAuthorizer {
  return createDefaultDenyPreActionAuthorizer({
    allow(input) {
      const decision = controller.decideToolCall(input.toolName, input.arguments);
      const verdict = decision === undefined
        ? { allowed: false, reason: `'${input.toolName}' is not a computer-use tool` }
        : { allowed: decision.verdict !== "deny", reason: decision.reason };
      // The approval handler ran first and approved; a deny here means the state changed since (a take-over).
      if (!verdict.allowed) controller.recordRefusedCall(input.toolName, input.arguments, verdict.reason);
      return verdict;
    }
  });
}
