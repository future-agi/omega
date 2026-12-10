import { describe, expect, it } from "vitest";
import { createCopySlashCommand, handleCopyCommand } from "./copy-surface.js";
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

describe("copy surface OSC 52 clipboard", () => {
  it("emits the exact OSC 52 escape sequence on a TTY even without an OS clipboard bridge", async () => {
    const out = capture();
    await handleCopyCommand({
      io: { stdout: out.stdout, isTty: true },
      json: false,
      text: "hi"
    });

    // base64("hi") === "aGk="
    expect(out.text()).toContain("\x1b]52;c;aGk=\x07");
  });

  it("also emits OSC 52 when the OS clipboard path succeeds", async () => {
    const out = capture();
    const copied: string[] = [];
    await handleCopyCommand({
      io: {
        stdout: out.stdout,
        isTty: true,
        copyText: (text) => {
          copied.push(text);
        }
      },
      json: false,
      text: "hi"
    });

    expect(copied).toEqual(["hi"]);
    expect(out.text()).toContain("\x1b]52;c;aGk=\x07");
    expect(out.text()).toContain("Copied");
  });

  it("does not inject the OSC 52 escape when output is not a TTY", async () => {
    const out = capture();
    await handleCopyCommand({
      io: { stdout: out.stdout, isTty: false },
      json: false,
      text: "hi"
    });

    expect(out.text()).not.toContain("\x1b]52;c;");
  });

  it("suppresses the OSC 52 escape in JSON mode so the receipt line stays parseable on a TTY", async () => {
    const out = capture();
    await handleCopyCommand({
      io: { stdout: out.stdout, isTty: true },
      json: true,
      text: "hi"
    });

    expect(out.text()).not.toContain("\x1b]52;c;");
    // The escape would otherwise prepend non-JSON bytes onto the machine-parsed line.
    expect(() => JSON.parse(out.text())).not.toThrow();
  });

  it("does not emit OSC 52 for empty text", async () => {
    const out = capture();
    await handleCopyCommand({
      io: { stdout: out.stdout, isTty: true },
      json: false,
      text: ""
    });

    expect(out.text()).not.toContain("\x1b]52;c;");
  });

  it("threads workflow cockpit evidence through /copy JSON output", async () => {
    const out = capture();
    const copied: string[] = [];
    const command = createCopySlashCommand({
      io: {
        stdout: out.stdout,
        copyText: async (text) => { copied.push(text); }
      },
      json: false,
      getText: () => "assistant reply",
      getLastWorkflowReceipt: copyWorkflowReceipt
    });

    await command.run("/copy --json", undefined as never);

    const receipt = JSON.parse(out.text()) as {
      copy: {
        ok: boolean;
        status: string;
        workflow: { summary: string; blocker?: string; last: { available: boolean } };
        modelTurn: boolean;
      };
    };
    expect(copied).toEqual(["assistant reply"]);
    expect(receipt.copy).toMatchObject({
      ok: true,
      status: "copied",
      workflow: {
        summary: "needs setup: next action Inspect /copy --json and /save <path> --json before claiming output handoff readiness.",
        blocker: "needs setup: next action Inspect /copy --json and /save <path> --json before claiming output handoff readiness.",
        last: { available: true }
      },
      modelTurn: false
    });
  });

  it("threads workflow cockpit evidence through empty /copy human output", async () => {
    const out = capture();
    const command = createCopySlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getText: () => "",
      getLastWorkflowReceipt: copyWorkflowReceipt
    });

    await command.run("/copy", undefined as never);

    expect(out.text()).toContain("Nothing to copy yet");
    expect(out.text()).toContain("Workflow: needs setup: next action Inspect /copy --json and /save <path> --json before claiming output handoff readiness.");
    expect(out.text()).toContain("inspect=/route last --json");
    expect(out.text()).toContain("control=/route elastic|auto|direct|organism|society");
  });
});

function copyWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "output handoff integration work",
      signalCount: 3,
      signals: ["copy", "save", "handoff"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-copy",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /copy --json and /save <path> --json before claiming output handoff readiness."]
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
