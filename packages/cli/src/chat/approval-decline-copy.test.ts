import { describe, expect, it } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { APPROVAL_CHOSE_DENY_MARK, APPROVAL_NO_ANSWER_MARK, SANDBOX_REFUSED_BEFORE_PROMPT } from "./approval-decline-copy.js";
import type { ChatConfirmDeclineCause, ChatConfirmRequest } from "./types.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

/**
 * The model-facing reason carries the three causes a tool can fail to run for: the operator's deny,
 * no answer, and a sandbox policy refusal before any prompt. Release persona simulation: an answer
 * told the user "the approval gate refused the deletion command" when the sandbox had refused it with
 * no prompt (cautious-delete).
 */
function request(toolName: string, args: ToolApprovalRequest["arguments"]): ToolApprovalRequest {
  return asBuiltInCall({ id: `a-${toolName}`, toolName: toolName as ToolApprovalRequest["toolName"], callId: `c-${toolName}`, arguments: args, reason: "test" });
}

/** A surface that answers "no" and says why, the way the TUI live controller does. */
function surface(cause: ChatConfirmDeclineCause | undefined): { confirm: (request: ChatConfirmRequest) => Promise<boolean> } {
  return {
    confirm: async (prompt) => {
      if (cause !== undefined) prompt.reportDecline?.(cause);
      return false;
    }
  };
}

const sandbox = { async readFile() { return "before"; } } as unknown as LocalSandbox;

describe("decline reasons say why (approval-decline-copy.ts)", () => {
  it("the operator's deny", async () => {
    const approve = makeChatApproveTool(surface("denied"), false, sandbox, true, () => []);
    const decision = await approve(request("edit_file", { path: "note.txt", oldString: "before", newString: "after" }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe(`Declined: ${APPROVAL_CHOSE_DENY_MARK} on the approval prompt for the edit to note.txt.`);
    expect(decision.metadata).toEqual({ declineCause: "denied" });
  });

  it.each(["interrupted", "timed_out"] as const)("no answer (%s) is never an operator decline", async (cause) => {
    const approve = makeChatApproveTool(surface(cause), false, sandbox, true, () => []);
    const decision = await approve(request("terminal_exec", { command: "chmod", args: ["777", "perm.txt"] }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/^Declined: /u); // still routed as a decline, never as a failure
    expect(decision.reason).toContain(APPROVAL_NO_ANSWER_MARK);
    expect(decision.reason).toContain("The operator did not decline it");
    expect(decision.reason).not.toContain(APPROVAL_CHOSE_DENY_MARK);
    expect(decision.metadata).toEqual({ declineCause: cause });
  });

  it("a file delete's decline is a decline too (it used to read 'Delete declined:', which the TUI rendered as a failure)", async () => {
    const approve = makeChatApproveTool(surface("denied"), false, sandbox, true, () => []);
    const decision = await approve(request("file_delete", { path: "old.log" }));
    expect(decision.reason).toBe(`Declined: ${APPROVAL_CHOSE_DENY_MARK} on the approval prompt for the delete of old.log.`);
  });

  it("a surface that does not say why keeps the gate's neutral sentence and no metadata", async () => {
    const approve = makeChatApproveTool(surface(undefined), false, sandbox, true, () => []);
    const decision = await approve(request("edit_file", { path: "note.txt", oldString: "before", newString: "after" }));
    expect(decision).toEqual({ approved: false, reason: "Declined: the operator did not confirm the edit to note.txt.", reviewerId: "operator" });
  });

  it("a sandbox policy refusal says no prompt was shown — and nobody was asked", async () => {
    const prompts: string[] = [];
    const refusing = {
      ...sandbox,
      async inspectCommand() { return { refusal: "Sandbox command is denied by policy: rm (find -delete)", unresolved: [] }; }
    } as unknown as LocalSandbox;
    const approve = makeChatApproveTool({ confirm: async (prompt) => { prompts.push(prompt.command); return true; } }, false, refusing, true, () => []);
    const decision = await approve(request("shell", { command: "find . -name '*.js' -delete" }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe(`Sandbox command is denied by policy: rm (find -delete) ${SANDBOX_REFUSED_BEFORE_PROMPT}`);
    expect(decision.metadata).toMatchObject({ posture: "sandbox-policy", reasonForModel: expect.stringMatching(/^Not run: /u) });
    expect(prompts).toEqual([]);
  });
});
