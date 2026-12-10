import { describe, expect, it } from "vitest";
import { codeWorkerChatSandboxPolicy } from "./code-worker-chat-runtime.js";

/**
 * `commandApproval.ask: "approveTool"` hands requires_approval commands to the run's approval gate. It is an operator
 * opt-in made in code; a worker profile is a file a project can ship, so the code worker never lets it carry `ask`.
 */
describe("the code worker's sandbox policy ignores `ask` from a worker profile file", () => {
  it("drops commandApproval.ask taken from a profile, and keeps the rest of the policy", () => {
    const profile = { commandApprovalPolicy: { requireApprovalFor: ["git push"], ask: "approveTool" } } as never;
    const policy = codeWorkerChatSandboxPolicy({ args: [], sandboxRoot: "/tmp/x", profile });
    expect(policy.commandApproval).toBeDefined();
    expect(Object.hasOwn(policy.commandApproval as object, "ask")).toBe(false);
    expect((policy.commandApproval as { requireApprovalFor?: string[] }).requireApprovalFor).toEqual(["git push"]);
    expect(policy.commandApprover).toBeTypeOf("function");
  });
});
