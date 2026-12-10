import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createDogfoodSlashCommand, type ChatDogfoodReceipt } from "./dogfood-surface.js";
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

function createSurface(workflowReceipt?: ChatWorkflowTurnReceipt) {
  const out = capture();
  const registry = new ChatSlashRegistry<undefined>();
  registry.register(createDogfoodSlashCommand<undefined>({
    io: { stdout: out.stdout },
    json: false,
    workspaceRoot: "/workspace",
    projectId: "project-a",
    sessionId: "session-a",
    isTty: false,
    usingReadline: false,
    rich: true,
    getModel: () => "fixture-model",
    getProviderId: () => "fixture-provider",
    getTurn: () => 2,
    getHistoryMessages: () => 5,
    getLastWorkflowReceipt: () => workflowReceipt
  }));
  return { out, registry };
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

describe("dogfood slash command", () => {
  it("emits release dogfood receipts without running commands", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/tty-check --json", undefined)).resolves.toBe(true);

    const lines = jsonLines(surface.out.text()) as Array<{ readonly dogfood: ChatDogfoodReceipt }>;
    expect(lines).toHaveLength(1);
    expect(lines[0]!.dogfood).toMatchObject({
      protocol: "omega-chat-dogfood/v0",
      command: "/dogfood",
      invokedAs: "/tty-check",
      status: "needs-tty",
      terminal: {
        isTty: false,
        usingReadline: false,
        rich: true,
        realProvider: true
      },
      safety: {
        receiptOnly: true,
        runsCommands: false,
        runsShell: false,
        writes: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(lines[0]!.dogfood.workflow).toBeUndefined();
  });

  it("threads latest workflow cockpit evidence through receipts and argument errors", async () => {
    const surface = createSurface(dogfoodWorkflowReceipt());

    await expect(surface.registry.dispatch("/dogfood --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/dogfood", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/dogfood now --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/tty-check now", undefined)).resolves.toBe(true);

    const lines = jsonLines(surface.out.text()) as Array<{
      readonly dogfood?: ChatDogfoodReceipt & {
        readonly workflow: { readonly summary: string; readonly blocker?: string; readonly last: { readonly available: boolean } };
      };
      readonly commandError?: {
        readonly workflow: { readonly summary: string; readonly blocker?: string; readonly last: { readonly available: boolean } };
      };
    }>;
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /dogfood --json before claiming release dogfood readiness.",
      blocker: "needs setup: next action Inspect /dogfood --json before claiming release dogfood readiness.",
      last: { available: true }
    };
    expect(lines[0]!.dogfood?.workflow).toMatchObject(expectedWorkflow);
    expect(lines[0]!.dogfood?.safety).toMatchObject({
      receiptOnly: true,
      runsShell: false,
      liveNetwork: false,
      modelTurn: false
    });
    expect(lines[1]!.commandError?.workflow).toMatchObject(expectedWorkflow);
    expect(surface.out.text()).toContain("workflow     needs setup: next action Inspect /dogfood --json before claiming release dogfood readiness.");
    expect(surface.out.text()).toContain("Workflow: needs setup: next action Inspect /dogfood --json before claiming release dogfood readiness.");
  });
});

function dogfoodWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "release dogfood needs organism evidence",
      signalCount: 3,
      signals: ["release", "dogfood", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-dogfood",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /dogfood --json before claiming release dogfood readiness."]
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
