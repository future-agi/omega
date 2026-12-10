/**
 * Lead ruling 116: before a society member's tool has its tests run, the session's own approval gate is asked ONCE,
 * with the request a call of that tool carries (its name and forgedToolAnnotations). So the tests ask exactly when
 * a call of the tool would ask in the session's approval mode: in `default` and `auto-edit` the card asks, in
 * `full-access` nothing asks, and in `plan` the gate refuses. In a headless run nobody can answer a card, so a step
 * that would ask is refused with that reason instead (the live controller's `headless` option).
 */
import type { ToolApprovalDecision, ToolApprovalRequest } from "@omega/core";
import type { ChatConfirmRequest } from "./types.js";
import { forgedToolAnnotations, type ForgedTool } from "./forged-tools.js";
import type { ForgedToolTestApproval } from "./forged-tool-tests.js";

/** The refusal a headless run gives when the session's approval mode would ask. */
export const FORGED_TOOL_TESTS_HEADLESS_REASON =
  "its tests need approval in this session's approval mode, and nobody can answer an approval card in this run (headless), so they did not run";

/** A confirm (the approval card) in, the session's approval gate out: `makeChatApproveTool` with the session's mode. */
export type ForgedToolTestGateFactory = (confirm: (request: ChatConfirmRequest) => Promise<boolean>) => (request: ToolApprovalRequest) => Promise<ToolApprovalDecision>;

/** The request a call of `tool` carries, with what is about to run as its arguments (the card shows them). */
export function forgedToolTestApprovalRequest(tool: ForgedTool, tests: number): ToolApprovalRequest {
  return {
    id: `forge-tests-${tool.name}`,
    callId: `forge-tests-${tool.name}`,
    toolName: tool.name,
    arguments: { run: `its ${tests} test${tests === 1 ? "" : "s"} in the forge sandbox, network denied, before it is saved` },
    reason: "A team member wrote this tool; its tests run its code before it is saved.",
    risk: forgedToolAnnotations(tool.name).risk ?? "high",
    annotations: forgedToolAnnotations(tool.name)
  };
}

/**
 * Ask the session's gate once per tool. `confirm` is the approval card; leave it out in a headless run, where a step
 * that would ask is refused with FORGED_TOOL_TESTS_HEADLESS_REASON instead of asking.
 */
export function forgedToolTestApproval(options: {
  readonly gate: ForgedToolTestGateFactory;
  readonly confirm?: (request: ChatConfirmRequest) => Promise<boolean>;
}): (tool: ForgedTool, tests: number) => Promise<ForgedToolTestApproval> {
  return async (tool, tests) => {
    let nobodyToAsk = false;
    const confirm = options.confirm ?? (async (): Promise<boolean> => { nobodyToAsk = true; return false; });
    const decision = await options.gate(confirm)(forgedToolTestApprovalRequest(tool, tests));
    if (decision.approved) return { approved: true };
    if (nobodyToAsk) return { approved: false, reason: FORGED_TOOL_TESTS_HEADLESS_REASON };
    return { approved: false, reason: `its tests were not approved, so they did not run: ${decision.reason ?? "declined"}` };
  };
}
