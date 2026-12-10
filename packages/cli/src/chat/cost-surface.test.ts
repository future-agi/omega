import { describe, expect, it } from "vitest";
import { createCostSlashCommand } from "./cost-surface.js";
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

function jsonLine(output: string): unknown {
  return JSON.parse(output.trim()) as unknown;
}

describe("cost slash surface", () => {
  it("threads latest workflow cockpit evidence through JSON and human cost receipts", () => {
    const receipt = costWorkflowReceipt();
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /cost --json before claiming spend/readiness posture.",
      blocker: "needs setup: next action Inspect /cost --json before claiming spend/readiness posture.",
      last: expect.objectContaining({ available: true })
    };
    const jsonOut = capture();
    const jsonCommand = createCostSlashCommand<void>({
      io: { stdout: jsonOut.stdout },
      json: false,
      getCost: () => ({ inputTokens: 1200, outputTokens: 340, usd: 0.04567, priced: true }),
      getLastWorkflowReceipt: () => receipt
    });

    void jsonCommand.run("/cost --json", undefined);

    expect(jsonLine(jsonOut.text())).toEqual({
      cost: expect.objectContaining({
        protocol: "omega-chat-cost/v0",
        inputTokens: 1200,
        outputTokens: 340,
        priced: true,
        usd: 0.0457,
        workflow: expect.objectContaining(expectedWorkflow),
        modelTurn: false
      })
    });

    const humanOut = capture();
    const humanCommand = createCostSlashCommand<void>({
      io: { stdout: humanOut.stdout },
      json: false,
      getCost: () => ({ inputTokens: 12, outputTokens: 8, usd: 0, priced: false }),
      getLastWorkflowReceipt: () => receipt
    });

    void humanCommand.run("/cost", undefined);

    expect(humanOut.text()).toContain("session: 12 tok in");
    expect(humanOut.text()).toContain("workflow: needs setup: next action Inspect /cost --json before claiming spend/readiness posture.");
  });
});

function costWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "cost posture integration work",
      signalCount: 3,
      signals: ["cost", "task distribution", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-cost",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /cost --json before claiming spend/readiness posture."]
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
