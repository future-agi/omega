import type { MemoryRecord, MemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  createProjectInitSlashCommand,
  type ProjectInitSandbox
} from "./project-init-surface.js";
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

describe("project init surface", () => {
  it("threads latest workflow cockpit evidence through init receipts and errors", async () => {
    const receipt = projectInitWorkflowReceipt();
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createProjectInitSlashCommand({
      sandbox: projectSandbox(),
      memory: memoryStore(),
      agentId: "fixture-agent",
      projectId: "fixture-project",
      io: { stdout: out.stdout },
      json: false,
      getLastWorkflowReceipt: () => receipt
    }));

    await expect(registry.dispatch("/init --json", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/init", undefined)).resolves.toBe(true);
    await expect(registry.dispatch("/init now --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text().split("\n").find((line) => line.includes("\"projectInit\""))!) as {
      projectInit: {
        workflow: {
          summary: string;
          blocker: string;
          last: { available: boolean };
        };
        safety: { modelTurn: boolean; writes: boolean };
      };
    };
    expect(parsed.projectInit.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /init --json before claiming project-memory readiness.",
      blocker: "needs setup: next action Inspect /init --json before claiming project-memory readiness.",
      last: { available: true }
    });
    expect(parsed.projectInit.safety).toMatchObject({ modelTurn: false, writes: true });
    expect(out.text()).toContain("Workflow: needs setup: next action Inspect /init --json before claiming project-memory readiness.");

    const error = JSON.parse(out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"))!) as {
      commandError: {
        workflow: { summary: string; last: { available: boolean } };
      };
    };
    expect(error.commandError.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /init --json before claiming project-memory readiness.",
      last: { available: true }
    });
  });
});

function projectSandbox(): ProjectInitSandbox {
  return {
    listFiles: async (target) => {
      if (target === ".") {
        return ["src", "package.json", "AGENTS.md"];
      }
      if (target === "src") {
        return [];
      }
      throw new Error("not a directory");
    },
    readFile: async (target) => {
      if (target === "package.json") {
        return "{\"name\":\"fixture-project\"}\n";
      }
      if (target === "AGENTS.md") {
        return "Always inspect workflow evidence before claiming readiness.\n";
      }
      throw new Error("not found");
    }
  };
}

function memoryStore(): MemoryStore {
  const records: MemoryRecord[] = [];
  return {
    put: async (record) => {
      const now = "2026-06-20T00:00:00.000Z";
      const next: MemoryRecord = {
        ...record,
        id: `memory-${records.length + 1}`,
        createdAt: now,
        updatedAt: now
      };
      records.push(next);
      return next;
    },
    search: async () => [],
    list: async () => records,
    delete: async () => false
  };
}

function projectInitWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "project initialization needs organism evidence",
      signalCount: 3,
      signals: ["memory", "setup", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-init",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /init --json before claiming project-memory readiness."]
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
