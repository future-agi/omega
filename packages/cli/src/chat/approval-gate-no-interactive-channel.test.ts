import {
  createOmega,
  type LocalSandbox,
  type ModelProvider,
  type ToolApprovalRequest,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { approvalDeclineMetadata, approvalDeclineReason } from "./approval-decline-copy.js";
import { makeChatApproveTool, requestChatConfirmationOutcome } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";
import { renderToolResultCard } from "./stream-records.js";
import { previewToolResult } from "./tui/tool-output-preview.js";
import type { ChatConfirmRequest } from "./types.js";

const request: ChatConfirmRequest = {
  command: "run_orchestration_script",
  risk: "high",
  factor: "orchestration_script",
  grants: [],
};

describe("G3: missing interactive approval channel", () => {
  it("reports a stable no_interactive_channel cause instead of an operator denial", async () => {
    const outcome = await requestChatConfirmationOutcome({}, false, request);

    expect(outcome).toEqual({ approved: false, cause: "no_interactive_channel" });
    expect(
      approvalDeclineReason(
        "the orchestration script",
        outcome.cause,
        "Declined: the operator did not approve the orchestration script.",
      ),
    ).toContain("no interactive channel was available");
    expect(
      approvalDeclineReason(
        "the orchestration script",
        outcome.cause,
        "Declined: the operator did not approve the orchestration script.",
      ),
    ).toContain(
      "Rerun the same omega chat command (for example, `omega chat --orchestration-scripts`) in an interactive terminal (TTY)",
    );
    expect(approvalDeclineMetadata(outcome.cause)).toEqual({
      metadata: { declineCause: "no_interactive_channel" },
    });
  });

  it("names the flag that runs a command naming a protected path in a script", async () => {
    const ask = async (path?: string) => {
      const unresolved = [
        { factor: "unresolvable_path_shape", detail: "x", ...(path && { path }) },
      ];
      const sandbox = {
        root: "/work",
        inspectCommand: async () => ({ unresolved }),
      } as unknown as LocalSandbox;
      const approve = makeChatApproveTool({ env: {} }, false, sandbox, false, () => []);
      const decision = await approve(
        asBuiltInCall({
          id: "approval-shell",
          toolName: "shell" as ToolApprovalRequest["toolName"],
          callId: "call-shell",
          arguments: { command: "tar -cf x.tar sub/.git" },
          reason: "test approval",
        }),
      );
      return typeof decision === "boolean" ? "" : decision.reason;
    };
    const flag = "runs only with `--dangerously-allow-all-tools`";
    const named = await ask("sub/.git");
    expect(named).toMatch(/^no_interactive_channel: /);
    expect(named).toContain(flag);
    expect(await ask()).not.toContain(flag);
  });

  it("names the flag for a script that writes a file or deletes a folder, and for no other command", async () => {
    const sandbox = {
      root: "/work",
      inspectCommand: async () => ({ unresolved: [] }),
    } as unknown as LocalSandbox;
    const approve = makeChatApproveTool({ env: {} }, false, sandbox, false, () => []);
    const ask = async (command: string) => {
      const decision = await approve(
        asBuiltInCall({
          id: "approval-shell",
          toolName: "shell" as ToolApprovalRequest["toolName"],
          callId: "call-shell",
          arguments: { command },
          reason: "test approval",
        }),
      );
      return typeof decision === "boolean" ? "" : (decision.reason ?? "");
    };
    const terminal =
      "Rerun `omega chat` in an interactive terminal (TTY) and ask again to see the approval card.";
    const script =
      "\nIn a script, start `omega chat` with `--dangerously-allow-all-tools`: every tool call then runs without a question, file writes and deletes too. Deny rules still hold.";
    for (const command of ["ls 1<> log.txt", "ls > log.txt", "aws s3 rm --recursive s3://b", "rm -rf old"])
      expect([command, (await ask(command)).endsWith(terminal + script)]).toEqual([command, true]);
    expect(await ask(`${"env ".repeat(4_000)}true`)).toContain(
      `${terminal}\nIn a script, pass the text in a file, or use \`--dangerously-allow-all-tools\``,
    );
    for (const command of ["git push", "sudo ls", "rm -rf /", "npm install x"])
      expect([command, (await ask(command)).endsWith(terminal)]).toEqual([command, true]);
  });

  it("shows the refusal and terminal command on both orchestration-script cards", async () => {
    const tool = createOrchestrationScriptTool({
      permissionMode: () => "default",
      getLauncher: () => {
        throw new Error("a refused call must not reach the launcher");
      },
      getSubagents: () => [],
      openJournal: () => {
        throw new Error("a refused call must not open a journal");
      },
      host: createInlineInterpreterHost(),
      env: {},
    });
    const provider: ModelProvider = {
      id: "no-interactive-channel-fixture",
      supports: ["text"],
      async generate({ messages }) {
        if (messages.some((message) => message.role === "tool"))
          return { content: "Fixture complete." };
        return {
          content: "",
          toolCalls: [{ id: "piped-script", name: tool.name, arguments: { script: "return 1;" } }],
        };
      },
    };
    const sandbox = { root: "/work" } as unknown as LocalSandbox;
    const approveTool = makeChatApproveTool({ env: {} }, false, sandbox, false, () => []);
    const app = createOmega({
      providers: [provider],
      tools: [tool],
      approveTool,
      approvalRiskThreshold: "high",
    });
    const run = await app.runtime.run(
      {
        id: "fixture",
        name: "Fixture",
        model: provider.id,
        instructions: "Check fixture",
        tools: [tool.name],
      },
      { input: "Run the fixture script" },
    );
    const result = run.toolResults[0]!;
    expect(result).toMatchObject({
      ok: false,
      metadata: { approval: { metadata: { declineCause: "no_interactive_channel" } } },
    });
    for (const card of [renderToolResultCard(result), previewToolResult(result).output]) {
      const words = card.replace(/│/gu, " ").replace(/\s+/gu, " ");
      expect.soft(words).toContain("no_interactive_channel");
      expect
        .soft(words)
        .toContain(
          "Rerun the same omega chat command (for example, `omega chat --orchestration-scripts`) in an interactive terminal (TTY)",
        );
      expect.soft(words).not.toContain("asked for your confirmation");
    }
  });

  it("keeps a real operator deny distinct", () => {
    expect(approvalDeclineReason("the orchestration script", "denied", "legacy")).toBe(
      "Declined: the operator chose deny on the approval prompt for the orchestration script. The script did not run. To run it, ask again in the chat and the approval card opens again.",
    );
  });
});
