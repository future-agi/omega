import { describe, expect, it } from "vitest";
import { createProcessSlashCommand } from "./process-surface.js";
import type { ChatStatusBackgroundTask } from "./status-formatters.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function jsonLine(text: string): Record<string, unknown> {
  const line = text.split("\n").find((candidate) => candidate.startsWith("{"));
  expect(line).toBeDefined();
  return JSON.parse(line!) as Record<string, unknown>;
}

describe("process slash command", () => {
  it("threads latest workflow cockpit evidence through the active process snapshot", async () => {
    const out = capture();
    let waited = 0;
    const command = createProcessSlashCommand<unknown>({
      io: { stdout: out.stdout },
      json: false,
      getTurn: () => 7,
      getBackgroundTasks: () => [backgroundTask()],
      waitForRunningBackgroundTasks: async (timeoutMs) => { waited = timeoutMs; },
      getLastWorkflowReceipt: () => processWorkflowReceipt()
    });

    await command.run("/ps --json", {});

    expect(waited).toBe(100);
    expect(jsonLine(out.text())).toMatchObject({
      ps: {
        foreground: { turn: 7, status: "idle" },
        backgroundCounts: { total: 1, running: 1 },
        workflow: {
          summary: "needs setup: next action Inspect /ps --json before claiming process supervision readiness.",
          blocker: "needs setup: next action Inspect /ps --json before claiming process supervision readiness.",
          last: { available: true }
        }
      }
    });

    const human = capture();
    const humanCommand = createProcessSlashCommand<unknown>({
      io: { stdout: human.stdout },
      json: false,
      getTurn: () => 7,
      getBackgroundTasks: () => [],
      waitForRunningBackgroundTasks: async () => undefined,
      getLastWorkflowReceipt: () => processWorkflowReceipt()
    });
    await humanCommand.run("/ps", {});
    expect(human.text()).toContain("workflow    needs setup: next action Inspect /ps --json before claiming process supervision readiness.");
  });
});

function backgroundTask(): ChatStatusBackgroundTask {
  return {
    id: "task_1",
    target: "coder",
    task: "wire process status",
    status: "running",
    startedAt: "2026-07-01T00:00:00.000Z",
    carriedTurns: 1
  };
}

function processWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "process supervision integration work",
      signalCount: 3,
      signals: ["process", "background", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-process",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /ps --json before claiming process supervision readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 3,
          lanes: ["coder", "direct", "society"],
          researcherLaneCount: 0,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 1,
          fullOrganismLaneMix: false
        }
      }
    }
  };
}
