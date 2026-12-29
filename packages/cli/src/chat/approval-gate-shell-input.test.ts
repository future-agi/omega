import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBaselineBashTools, type ToolApprovalRequest } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { createReadRootSandbox } from "./read-root-sandbox.js";

const root = mkdtempSync(path.join(tmpdir(), "omega-shell-input-gate-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sandbox = createReadRootSandbox({
  primaryRoot: root,
  policyOptions: { confineShell: "off" },
});
const tool = createBaselineBashTools({
  backgroundJobs: true,
  backgroundInput: true,
  allowNetwork: false,
}).find(({ name }) => name === "shell_input")!;

/** What the chat's gate does with text for a running shell, and how often the person is asked. */
async function gate(mode: "default" | "auto-edit" | "plan", answer: boolean, times = 1) {
  let asked = 0;
  const io = { confirm: async () => ((asked += 1), answer) };
  const none = (): readonly never[] => [];
  const approve = makeChatApproveTool(
    io,
    false,
    sandbox,
    true,
    none,
    undefined,
    undefined,
    () => mode,
  );
  let approved = false;
  for (let time = 0; time < times; time += 1)
    approved = (
      await approve({
        id: `approval-${time}`,
        toolName: "shell_input",
        callId: `call-${time}`,
        arguments: { jobId: "job_000000000000", text: "npm publish\n" },
        annotations: tool.annotations!,
        reason: "test",
      } as unknown as ToolApprovalRequest)
    ).approved;
  return { asked, approved };
}

describe("text for a running shell at the chat's gate", () => {
  it.each(["default", "auto-edit"] as const)("asks the person each time (%s)", async (mode) => {
    expect(await gate(mode, false)).toEqual({ asked: 1, approved: false });
    expect(await gate(mode, true, 2)).toEqual({ asked: 2, approved: true });
  });

  it("is refused in plan mode without a question", async () => {
    expect(await gate("plan", true)).toEqual({ asked: 0, approved: false });
  });
});
