import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  buildChatVerificationPlanReceipt,
  createVerificationSlashCommand
} from "./verification-surface.js";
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

describe("verification surface", () => {
  it("emits a native no-turn M-1 release verification plan", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createVerificationSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/verify m1 release --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      verify: {
        protocol: string;
        command: string;
        status: string;
        target: { raw: string; normalized: string; inferredKind: string };
        plan: {
          steps: Array<{ id: string; commands: string[]; executesInReceipt: boolean }>;
          commandQueue: string[];
          runnableCommands: string[];
        };
        safety: {
          receiptOnly: boolean;
          runsCommands: boolean;
          runsShell: boolean;
          writes: boolean;
          startsServer: boolean;
          readsSecrets: boolean;
          liveNetwork: boolean;
          modelTurn: boolean;
        };
        next: string[];
      };
    };
    expect(parsed.verify).toEqual(expect.objectContaining({
      protocol: "omega-chat-verification-plan/v0",
      command: "/verify",
      status: "ready",
      target: {
        raw: "m1 release",
        normalized: "m1 release",
        inferredKind: "m1-release"
      }
    }));
    expect(parsed.verify.safety).toEqual({
      receiptOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    });
    expect(parsed.verify.plan.commandQueue).toEqual(expect.arrayContaining([
      "/setup verify --json",
      "/readiness --json",
      "/release run --json",
      "/release package-proof --json",
      "/handoff --json"
    ]));
    expect(parsed.verify.plan.runnableCommands).toEqual(parsed.verify.plan.commandQueue);
    expect(parsed.verify.plan.steps.every((step) => step.executesInReceipt === false)).toBe(true);
    expect(parsed.verify.next).toEqual(expect.arrayContaining(["/commands verify --json"]));
  });

  it("classifies setup, context, code, and general verification targets deterministically", () => {
    expect(buildChatVerificationPlanReceipt({ target: "setup onboarding" }).target.inferredKind).toBe("setup");
    expect(buildChatVerificationPlanReceipt({ target: "handoff context" }).target.inferredKind).toBe("context");
    expect(buildChatVerificationPlanReceipt({ target: "code checks" }).target.inferredKind).toBe("code");
    const general = buildChatVerificationPlanReceipt({});
    expect(general.target).toEqual({
      normalized: "general",
      inferredKind: "general"
    });
    expect(general.plan.commandQueue).toEqual(expect.arrayContaining([
      "/health --json",
      "/platforms --parity --json",
      "/release --json"
    ]));
  });

  it("threads latest workflow cockpit evidence through verification plans", async () => {
    const receipt = verificationWorkflowReceipt();
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createVerificationSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getLastWorkflowReceipt: () => receipt
    }));

    await expect(registry.dispatch("/verify code checks --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/verify setup", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text().split("\n").find((line) => line.startsWith("{\"verify\":"))!) as {
      verify: {
        workflow: {
          summary: string;
          blocker: string;
          last: { available: boolean };
        };
        safety: { modelTurn: boolean; runsCommands: boolean };
      };
    };
    expect(parsed.verify.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /verify --json before claiming verification readiness.",
      blocker: "needs setup: next action Inspect /verify --json before claiming verification readiness.",
      last: { available: true }
    });
    expect(parsed.verify.safety).toMatchObject({ modelTurn: false, runsCommands: false });
    expect(out.text()).toContain("workflow: needs setup: next action Inspect /verify --json before claiming verification readiness.");
  });
});

function verificationWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "verification planning needs organism evidence",
      signalCount: 3,
      signals: ["verification", "task distribution", "safety"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-verify",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /verify --json before claiming verification readiness."]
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
