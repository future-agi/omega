import { describe, expect, it, afterEach, beforeEach } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDefaultChatOperatorState } from "./operator-state.js";
import { createFeedbackSlashCommand } from "./feedback-surface.js";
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

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

describe("feedback slash command", () => {
  it("threads latest workflow cockpit evidence through feedback receipts", () => {
    const out = capture();
    const state = createDefaultChatOperatorState();
    const command = createFeedbackSlashCommand<unknown>({
      io: { stdout: out.stdout },
      json: false,
      state,
      getLastWorkflowReceipt: () => feedbackWorkflowReceipt()
    });

    void command.run("/feedback preserve organism evidence --json", {});
    void command.run("/feedback --json", {});

    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /feedback --json before claiming feedback integration.",
      blocker: "needs setup: next action Inspect /feedback --json before claiming feedback integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    };
    expect(jsonLines(out.text())).toMatchObject([
      {
        feedback: {
          ok: true,
          item: { id: "fb-1", text: "preserve organism evidence" },
          workflow: expectedWorkflow
        }
      },
      {
        feedback: {
          items: [{ id: "fb-1", text: "preserve organism evidence" }],
          workflow: expectedWorkflow
        }
      }
    ]);

    const human = capture();
    const humanCommand = createFeedbackSlashCommand<unknown>({
      io: { stdout: human.stdout },
      json: false,
      state: createDefaultChatOperatorState(),
      getLastWorkflowReceipt: () => feedbackWorkflowReceipt()
    });
    void humanCommand.run("/feedback", {});
    expect(human.text()).toContain("workflow: needs setup: next action Inspect /feedback --json before claiming feedback integration.");
  });
});

describe("feedback export — redacted local pack", () => {
  let workspaceRoot: string;
  let home: string;
  let env: NodeJS.ProcessEnv;
  const secret = "sk-ant-api03-abcdEFGH1234567890ijklMNOP";

  beforeEach(() => {
    workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-fb-ws-"));
    home = mkdtempSync(path.join(tmpdir(), "omega-fb-home-"));
    env = { OMEGA_HOME: home };
  });

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it("writes a redacted pack and no secret survives on disk", () => {
    const out = capture();
    const state = createDefaultChatOperatorState();
    state.feedbackItems.push({ id: "fb-1", text: `broke with key ${secret}`, createdAt: "2026-07-05T00:00:00.000Z" });
    const command = createFeedbackSlashCommand<unknown>({
      io: { stdout: out.stdout },
      json: false,
      state,
      workspaceRoot,
      env,
      now: () => new Date("2026-07-05T12:00:00.000Z"),
      sessionId: "sess-1",
      getModel: () => "gemini-3.5-flash",
      getProviderId: () => "vertex"
    });

    void command.run("/feedback export", {});

    expect(out.text()).toContain("feedback pack written");
    expect(out.text()).toContain("redacted");
    expect(out.text()).not.toContain(secret);

    const packFile = readdirSync(path.join(workspaceRoot, ".omega")).find((f) => f.startsWith("feedback-pack-"));
    expect(packFile).toBeDefined();
    const onDisk = readFileSync(path.join(workspaceRoot, ".omega", packFile!), "utf8");
    expect(onDisk).not.toContain(secret);
    expect(JSON.parse(onDisk).feedback[0].text).toBe("[redacted]");
    expect(JSON.parse(onDisk).protocol).toBe("omega-local-feedback-pack/v1");
  });

  it("emits a JSON export receipt with the pack embedded and redacted", () => {
    const state = createDefaultChatOperatorState();
    state.feedbackItems.push({ id: "fb-1", text: `token=${secret}`, createdAt: "2026-07-05T00:00:00.000Z" });
    const out = capture();
    const command = createFeedbackSlashCommand<unknown>({
      io: { stdout: out.stdout },
      json: true,
      state,
      workspaceRoot,
      env,
      now: () => new Date("2026-07-05T12:00:00.000Z")
    });

    void command.run("/feedback export", {});
    const parsed = JSON.parse(out.text().trim()) as { feedbackExport: { ok: boolean; file: string; pack: { integrity: { hash: string } } } };
    expect(parsed.feedbackExport.ok).toBe(true);
    expect(parsed.feedbackExport.file.startsWith(".omega/feedback-pack-")).toBe(true);
    expect(parsed.feedbackExport.pack.integrity.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(out.text()).not.toContain(secret);
  });

  it("refuses cleanly without a workspace", () => {
    const out = capture();
    const command = createFeedbackSlashCommand<unknown>({
      io: { stdout: out.stdout },
      json: false,
      state: createDefaultChatOperatorState()
    });
    void command.run("/feedback export", {});
    expect(out.text()).toContain("needs a workspace");
  });
});

function feedbackWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "feedback integration work",
      signalCount: 3,
      signals: ["feedback", "learning", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-feedback",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /feedback --json before claiming feedback integration."]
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
