import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createBugSlashCommand } from "./bug-surface.js";
import { createDefaultChatOperatorState } from "./operator-state.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

describe("bug surface", () => {
  it("threads latest workflow cockpit evidence through bug receipts", async () => {
    const receipt = bugWorkflowReceipt();
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createBugSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      sessionId: "session-bug",
      projectId: "project-bug",
      workspaceRoot: "/workspace",
      getProviderId: () => "fixture-provider",
      operator: createDefaultChatOperatorState(),
      getModel: () => "fixture-model",
      getTurns: () => 2,
      getHistoryMessages: () => 5,
      getLastWorkflowReceipt: () => receipt
    }));

    await expect(registry.dispatch("/bug parser stalls --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/bug", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text().split("\n").find((line) => line.startsWith("{\"bug\":"))!) as {
      bug: {
        status: string;
        workflow: {
          summary: string;
          blocker: string;
          last: { available: boolean };
        };
        boundary: { modelTurn: boolean; sentExternally: boolean };
      };
    };
    expect(parsed.bug).toMatchObject({
      status: "recorded",
      workflow: {
        summary: "needs setup: next action Inspect /bug --json before claiming failure-report readiness.",
        blocker: "needs setup: next action Inspect /bug --json before claiming failure-report readiness.",
        last: { available: true }
      },
      boundary: { modelTurn: false, sentExternally: false }
    });
    expect(out.text()).toContain("workflow     : needs setup: next action Inspect /bug --json before claiming failure-report readiness.");
  });
});

function bugWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "failure diagnosis needs organism evidence",
      signalCount: 3,
      signals: ["bug", "failure", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-bug",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /bug --json before claiming failure-report readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked"
      }
    }
  };
}
