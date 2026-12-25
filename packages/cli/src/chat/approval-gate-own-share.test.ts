/** What the sandbox cannot tell about a path outside the workspace stands on the card, beside the path. */
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import type { ChatConfirmRequest } from "./types.js";

it("the card says that a path through a share may lead to a protected file", async () => {
  const detail =
    "a path through a share of this computer: its folder is not known, so it may be a protected file";
  const sandbox = new LocalSandbox({ mode: "local", root: process.cwd() });
  sandbox.inspectCommand = async () => ({
    unresolved: [{ factor: "unresolvable_path_shape", detail }],
  });
  const asked: ChatConfirmRequest[] = [];
  const approve = makeChatApproveTool(
    {
      confirm: async (request: ChatConfirmRequest) => {
        asked.push(request);
        return false;
      },
    },
    false,
    sandbox,
    true,
    () => [],
    undefined,
    undefined,
    undefined,
    undefined,
    () => true,
  );
  const decision = await approve(
    asBuiltInCall({
      id: "approval-shell",
      toolName: "shell" as ToolApprovalRequest["toolName"],
      callId: "call-shell",
      arguments: { command: "cat /outside/notes.txt" },
      reason: "test approval",
    }),
  );
  expect(decision.approved).toBe(false);
  expect(asked).toHaveLength(1);
  expect(asked[0]?.detail).toContain(detail);
  expect(asked[0]?.detail).toContain("outside workspace: /outside/notes.txt");
});
