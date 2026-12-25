import { describe, expect, it } from "vitest";
import { createClearSlashCommand } from "./clear-surface.js";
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

describe("clear surface", () => {
  it("is one line for a person, and the JSON form stays", async () => {
    const run = async (line: string): Promise<string> => {
      const out = capture();
      const command = createClearSlashCommand({
        io: { stdout: out.stdout }, person: () => true, json: false, isTty: true,
        resetChat: async () => ({ kind: "fresh", sessionId: "chat-2", recordId: "r2", preserved: { sessionId: "chat-1", turns: 2 } }),
        getLastWorkflowReceipt: resetWorkflowReceipt
      });
      await command.run(line, undefined as never);
      return out.text();
    };
    expect(await run("/clear")).toBe("\n  Chat cleared. The earlier one is kept: /resume\n");
    expect(await run("/clear --json")).toContain("omega-chat-clear");
  });

  it("threads workflow cockpit evidence through chat reset receipts", async () => {
    const out = capture();
    let resets = 0;
    const command = createClearSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      isTty: false,
      resetChat: async () => { resets += 1; },
      getLastWorkflowReceipt: resetWorkflowReceipt
    });

    await command.run("/clear --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      cleared: {
        workflowCleared: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(parsed.cleared).toMatchObject({
      workflowCleared: true,
      workflow: {
        summary: "needs setup: next action Inspect /clear --json before claiming reset context readiness.",
        blocker: "needs setup: next action Inspect /clear --json before claiming reset context readiness.",
        last: { available: true }
      }
    });
    expect(resets).toBe(1);

    const human = capture();
    const humanCommand = createClearSlashCommand({
      io: { stdout: human.stdout },
      json: false,
      isTty: false,
      resetChat: async () => { resets += 1; },
      getLastWorkflowReceipt: resetWorkflowReceipt
    });

    await humanCommand.run("/clear", undefined as never);

    expect(human.text()).toContain("Prior workflow: needs setup: next action Inspect /clear --json before claiming reset context readiness.");
    expect(human.text()).toContain("inspect=/route last --json");
    expect(human.text()).toContain("control=/route elastic|auto|direct|organism|society");
    expect(human.text()).toContain("Workflow receipt cleared for reset chat context.");
  });

  it("threads workflow cockpit evidence through screen-only clear without clearing workflow", async () => {
    const out = capture();
    let resets = 0;
    const command = createClearSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      isTty: false,
      resetChat: async () => { resets += 1; },
      getLastWorkflowReceipt: resetWorkflowReceipt
    });

    await command.run("/clear screen --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      cleared: {
        workflowCleared?: boolean;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
      };
    };
    expect(parsed.cleared.workflowCleared).toBeUndefined();
    expect(parsed.cleared.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /clear --json before claiming reset context readiness.",
      blocker: "needs setup: next action Inspect /clear --json before claiming reset context readiness.",
      last: { available: true }
    });
    expect(resets).toBe(0);
  });
});

function resetWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "clear reset integration work",
      signalCount: 3,
      signals: ["clear", "reset", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-clear",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /clear --json before claiming reset context readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}
