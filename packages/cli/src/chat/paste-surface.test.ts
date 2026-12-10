import { describe, expect, it } from "vitest";
import { createPasteSlashCommand, handlePasteCommand } from "./paste-surface.js";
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

describe("paste surface", () => {
  it("returns clipboard text from an injected reader as a human receipt", () => {
    const out = capture();
    handlePasteCommand({
      io: { stdout: out.stdout },
      json: false,
      readClipboard: () => "fix the failing test in src/foo.ts"
    });

    expect(out.text()).toContain("Clipboard contents");
    expect(out.text()).toContain("fix the failing test in src/foo.ts");
  });

  it("returns the pasted text in a JSON receipt", () => {
    const out = capture();
    handlePasteCommand({
      io: { stdout: out.stdout },
      json: true,
      readClipboard: () => "hello world"
    });

    const parsed = JSON.parse(out.text()) as { paste: { protocol: string; ok: boolean; status: string; text: string; chars: number } };
    expect(parsed.paste).toEqual(expect.objectContaining({
      protocol: "omega-chat-paste/v0",
      ok: true,
      status: "pasted",
      text: "hello world",
      chars: 11
    }));
  });

  it("returns the unavailable receipt when the clipboard read returns undefined", () => {
    const out = capture();
    handlePasteCommand({
      io: { stdout: out.stdout },
      json: false,
      readClipboard: () => undefined
    });

    expect(out.text()).toContain("Clipboard unavailable");
  });

  it("returns the unavailable receipt when the clipboard reader throws", () => {
    const out = capture();
    handlePasteCommand({
      io: { stdout: out.stdout },
      json: true,
      readClipboard: () => {
        throw new Error("pbpaste missing");
      }
    });

    const parsed = JSON.parse(out.text()) as { paste: { ok: boolean; status: string; reason: string } };
    expect(parsed.paste).toEqual(expect.objectContaining({
      ok: false,
      status: "unavailable",
      reason: "clipboard_unavailable"
    }));
  });

  it("reports an empty clipboard distinctly from an unavailable one", () => {
    const out = capture();
    handlePasteCommand({
      io: { stdout: out.stdout },
      json: true,
      readClipboard: () => ""
    });

    const parsed = JSON.parse(out.text()) as { paste: { ok: boolean; status: string } };
    expect(parsed.paste).toEqual(expect.objectContaining({ ok: false, status: "empty" }));
  });

  it("registers /paste with the expected palette summary and matcher", () => {
    const out = capture();
    const command = createPasteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      readClipboard: () => "queued"
    });

    expect(command.name).toBe("/paste");
    expect(command.summary).toBe("paste clipboard contents into the next prompt");
    expect(command.match?.("/paste")).toBe(true);
    expect(command.match?.("/pastebin")).toBe(false);
  });

  it("rejects unexpected arguments with a command error", async () => {
    const out = capture();
    const command = createPasteSlashCommand({
      io: { stdout: out.stdout },
      json: true,
      readClipboard: () => "queued"
    });

    await command.run("/paste extra", undefined as never);

    const parsed = JSON.parse(out.text()) as { commandError: { token: string; reason: string } };
    expect(parsed.commandError).toEqual(expect.objectContaining({
      token: "/paste",
      reason: "unexpected-arguments"
    }));
  });

  it("threads workflow cockpit evidence through /paste JSON output", () => {
    const out = capture();
    const command = createPasteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      readClipboard: () => "use the full organism path for this task",
      getLastWorkflowReceipt: pasteWorkflowReceipt
    });

    command.run("/paste --json", undefined as never);

    const parsed = JSON.parse(out.text()) as {
      paste: {
        ok: boolean;
        status: string;
        text: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        modelTurn: boolean;
      };
    };
    expect(parsed.paste).toMatchObject({
      ok: true,
      status: "pasted",
      text: "use the full organism path for this task",
      workflow: {
        summary: "needs setup: next action Inspect /paste --json before claiming clipboard handoff readiness.",
        blocker: "needs setup: next action Inspect /paste --json before claiming clipboard handoff readiness.",
        last: { available: true }
      },
      modelTurn: false
    });
  });

  it("threads workflow cockpit evidence through unavailable /paste human output", () => {
    const out = capture();
    const command = createPasteSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      readClipboard: () => undefined,
      getLastWorkflowReceipt: pasteWorkflowReceipt
    });

    command.run("/paste", undefined as never);

    expect(out.text()).toContain("Clipboard unavailable");
    expect(out.text()).toContain("Workflow: needs setup: next action Inspect /paste --json before claiming clipboard handoff readiness.");
    expect(out.text()).toContain("inspect=/route last --json");
    expect(out.text()).toContain("control=/route elastic|auto|direct|organism|society");
  });
});

function pasteWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "clipboard handoff integration work",
      signalCount: 3,
      signals: ["paste", "clipboard", "handoff"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-paste",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /paste --json before claiming clipboard handoff readiness."]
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
