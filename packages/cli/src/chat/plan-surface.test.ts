import type { Message, RunOutput } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createPlanSlashCommand } from "./plan-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";
import type { ChatPlanStepConfirm } from "../chat-plan.js";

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

function createHarness(input: {
  readonly globalJson?: boolean;
  readonly workflowReceipt?: ChatWorkflowTurnReceipt;
  readonly planText?: string;
} = {}): {
  readonly out: ReturnType<typeof capture>;
  readonly prompts: readonly string[];
  readonly confirmations: readonly ChatPlanStepConfirm[];
  readonly persisted: readonly Message[][];
  readonly run: (line: string) => Promise<void>;
} {
  const out = capture();
  const history: Message[] = [];
  const prompts: string[] = [];
  const confirmations: ChatPlanStepConfirm[] = [];
  const persisted: Message[][] = [];
  const command = createPlanSlashCommand({
    io: { stdout: out.stdout },
    json: input.globalJson ?? false,
    getHistory: () => history,
    runModel: async (modelInput) => {
      prompts.push(modelInput);
      return runOutput({
        id: `run-${prompts.length}`,
        content: modelInput.includes("Execute ONLY this step")
          ? `completed ${prompts.length}`
          : input.planText ?? planText()
      });
    },
    confirmStep: async (request) => {
      confirmations.push(request);
      return "approved";
    },
    persistTranscript: async (nextHistory) => {
      persisted.push([...nextHistory]);
    },
    ...(input.workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => input.workflowReceipt } : {})
  });
  return {
    out,
    prompts,
    confirmations,
    persisted,
    run: async (line: string) => {
      await command.run(line, {});
    }
  };
}

function runOutput(input: { readonly id: string; readonly content: string }): RunOutput {
  return {
    id: input.id,
    agentId: "omega-chat",
    sessionId: "session-plan",
    content: input.content,
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: `trace-${input.id}`
  };
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

describe("plan slash surface", () => {
  it("threads workflow cockpit evidence through plan prompts, JSON receipts, gated steps, and persistence", async () => {
    const h = createHarness({ workflowReceipt: planWorkflowReceipt() });

    await h.run("/plan --json wire three lane breakdown");

    expect(h.prompts[0]).toContain("GOAL: wire three lane breakdown");
    expect(h.prompts[0]).toContain("Current Omega workflow evidence:");
    expect(h.prompts[0]).toContain("needs setup: next action Inspect /plan --json before claiming plan distribution readiness.");
    expect(h.prompts.filter((prompt) => prompt.includes("Execute ONLY this step"))).toHaveLength(2);
    expect(h.confirmations).toEqual([
      expect.objectContaining({
        command: "edit task distribution planner",
        risk: "high",
        factor: "high_risk_step"
      })
    ]);

    const receipts = jsonLines(h.out.text());
    expect(receipts[0]).toMatchObject({
      plan: {
        kind: "omega-chat-plan/v0",
        goal: "wire three lane breakdown",
        workflow: {
          summary: "needs setup: next action Inspect /plan --json before claiming plan distribution readiness.",
          blocker: "needs setup: next action Inspect /plan --json before claiming plan distribution readiness.",
          last: { available: true }
        }
      }
    });
    expect(receipts[1]).toMatchObject({
      planExecution: {
        goal: "wire three lane breakdown",
        aborted: false,
        steps: [
          expect.objectContaining({ status: "ran" }),
          expect.objectContaining({ status: "ran" })
        ],
        workflow: {
          summary: "needs setup: next action Inspect /plan --json before claiming plan distribution readiness.",
          blocker: "needs setup: next action Inspect /plan --json before claiming plan distribution readiness.",
          last: { available: true }
        }
      }
    });
    expect(JSON.stringify(h.persisted[0])).toContain("[plan step 1] Inspect plan route evidence");
    expect(JSON.stringify(h.persisted[0])).toContain("[plan step 2] Wire task distribution planner");
  });

  it("prints workflow cockpit evidence in human plan output", async () => {
    const h = createHarness({ workflowReceipt: planWorkflowReceipt() });

    await h.run("/plan wire three lane breakdown");

    expect(h.out.text()).toContain("drafting a plan for: wire three lane breakdown");
    expect(h.out.text()).toContain("workflow: needs setup: next action Inspect /plan --json before claiming plan distribution readiness.");
    expect(h.out.text()).toContain("inspect=/route last --json");
    expect(h.out.text()).toContain("plan complete");
  });
});

function planText(): string {
  return [
    "```json",
    JSON.stringify({
      summary: "Wire planning through organism evidence.",
      steps: [
        {
          title: "Inspect plan route evidence",
          intent: "Check the latest workflow blocker before changing task distribution.",
          risk: "low",
          reversible: true,
          reversibility: "No state changes.",
          preview: "/route last --json"
        },
        {
          title: "Wire task distribution planner",
          intent: "Thread organism evidence into the plan path.",
          risk: "high",
          reversible: true,
          reversibility: "Revert the code change.",
          preview: "edit task distribution planner"
        }
      ]
    }),
    "```"
  ].join("\n");
}

function planWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "plan distribution integration work",
      signalCount: 3,
      signals: ["plan", "task distribution", "organism"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-plan",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /plan --json before claiming plan distribution readiness."]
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
