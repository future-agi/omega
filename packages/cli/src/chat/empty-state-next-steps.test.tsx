/**
 * GATE-RW-205 (QA-0286) — every idle/empty-state control receipt must report WHY it cannot act
 * AND give a next step, the way /verify and /eval already do. The 2026-09-11 TUI re-walk at pin
 * f58c8374 found four that stated only the why: /redo, /undo, /side and /stop.
 *
 * These tests drive the REAL call sites (the live controller's undo/redo handlers, both /side
 * formatting paths, and the Ink app's idle /stop branch) — not the copy module — so reverting the
 * source change makes them fail on the assertion, not on a missing import.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { ChatApp } from "./tui/App.js";
import { createTrackedInkRenderer } from "./tui/ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { COMPOSER_ALT_ENTER_MS } from "./tui/terminal-input.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./tui/types.js";
import { createDefaultChatOperatorState, handleSideNoteCommand } from "./operator-state.js";
import { createOperatorControlSlashCommands } from "./operator-controls-surface.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const IDLE_STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

function messageCollector(): { readonly handlers: TuiEventHandlers; readonly messages: TuiMessage[] } {
  const messages: TuiMessage[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
  return { handlers, messages };
}

/** Types a slash line into the Ink composer and submits it (mirrors App.test.tsx's helper). */
async function submitSlashLine(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  line: string
): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await new Promise((resolve) => setImmediate(resolve));
  stdin.write(String.fromCharCode(27)); // Esc dismisses the slash menu
  await vi.waitFor(() => {
    const frame = lastFrame() ?? "";
    expect(frame).not.toMatch(/esc dismiss|Enter chooses/iu);
    expect(frame).not.toMatch(/run command/i);
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  stdin.write("\r");
}

describe("GATE-RW-205 — empty-state control receipts give a next step", () => {
  it("/undo and /redo point somewhere when their stacks are empty", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-empty-state-"));
    const c = messageCollector();
    const controller = createLiveTuiController({
      io: { memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
      args: ["--backend", "echo", "--session", "gate-rw-205"],
      workspaceRoot
    });
    try {
      await controller.start(c.handlers);
      controller.undoEdits?.();
      controller.redoEdits?.();
      const undo = c.messages.find((m) => m.text.startsWith("Nothing to undo."));
      const redo = c.messages.find((m) => m.text.startsWith("Nothing to redo."));
      expect(undo?.text, "/undo receipt").toBeDefined();
      expect(redo?.text, "/redo receipt").toBeDefined();
      expect.soft(undo?.text, "/undo must give a next step").toContain("/redo makes again");
      expect.soft(undo?.text, "/undo must give a next step").toContain("/rewind --files");
      expect.soft(redo?.text, "/redo must give a next step").toContain("/undo takes the last change back");
    } finally {
      await controller.shutdown?.();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  }, 60_000);

  // The undo stacks live in the process: after a resume, say the earlier edits are not tracked.
  it("/undo in a resumed session (startup or /resume) says edits from before the resume are not tracked", async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-empty-state-"));
    // A chat's start writes Omega's home: a temporary one, not the person's.
    vi.stubEnv("OMEGA_HOME", path.join(workspaceRoot, ".omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(workspaceRoot, ".omega-brain"));
    const sessionStore = new InMemoryDurableRunStore();
    const args = ["--backend", "echo", "--session", "undo-after-resume"];
    const first = messageCollector();
    const settled: boolean[] = [];
    const firstController = createLiveTuiController({
      io: { memory: new InMemoryMemoryStore(), sessionStore, workspace: workspaceRoot },
      args,
      workspaceRoot
    });
    const resumed = messageCollector();
    const resumedController = createLiveTuiController({
      io: { memory: new InMemoryMemoryStore(), sessionStore, workspace: workspaceRoot },
      args,
      workspaceRoot
    });
    try {
      await firstController.start({ ...first.handlers, onStatus: (s) => { if (s.settledTurn === true) settled.push(true); } });
      firstController.undoEdits?.();
      const plain = first.messages.find((m) => m.text.includes("Nothing to undo"));
      expect(plain?.text).toBeDefined();
      expect(plain?.text).not.toContain("resumed");
      firstController.submit("hello before the resume");
      await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(1), { timeout: 30_000 });
      await firstController.shutdown?.();

      await resumedController.start(resumed.handlers);
      resumedController.undoEdits?.();
      const undo = resumed.messages.find((m) => m.text.includes("Nothing to undo"));
      expect(undo?.text).toContain("Edits made before this chat was resumed are not tracked by /undo; git can bring them back.");
      // After /new the live session is a fresh one: the plain receipt again.
      resumedController.dispatchSlash?.("/new");
      await vi.waitFor(() => {
        resumedController.undoEdits?.();
        const last = resumed.messages.filter((m) => m.text.includes("Nothing to undo")).at(-1);
        expect(last?.text).toBeDefined();
        expect(last?.text).not.toContain("resumed");
      }, { timeout: 20_000 });
      // A mid-session /resume restores the saved session: its earlier edits are untracked again.
      resumedController.dispatchSlash?.("/resume undo-after-resume");
      await vi.waitFor(() => {
        resumedController.undoEdits?.();
        const last = resumed.messages.filter((m) => m.text.includes("Nothing to undo")).at(-1);
        expect(last?.text).toContain("Edits made before this chat was resumed are not tracked by /undo");
      }, { timeout: 20_000 });
    } finally {
      await resumedController.shutdown?.();
      vi.unstubAllEnvs();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  }, 90_000);

  it("/side points somewhere when no side-channel notes are active (plain path)", () => {
    const receipt = handleSideNoteCommand("", createDefaultChatOperatorState(), false);
    expect(receipt).toContain("No side-channel notes are active.");
    expect(receipt, "/side must give a next step").toContain("next:");
  });

  it("/side points somewhere when no notes are active and a workflow cockpit is attached", () => {
    const buffer: string[] = [];
    const commands = createOperatorControlSlashCommands({
      io: { stdout: { write: (value: string) => { buffer.push(value); return true; } } },
      json: false,
      rich: true,
      state: createDefaultChatOperatorState(),
      getLastWorkflowReceipt: () => operatorWorkflowReceipt()
    });
    const side = commands.find((candidate): candidate is ChatSlashCommand<unknown> => candidate.name === "/side");
    expect(side).toBeDefined();
    void side?.run("/side", {});
    const receipt = buffer.join("");
    expect(receipt).toContain("No side-channel notes are active.");
    expect(receipt).toContain("workflow: ");
    expect(receipt, "/side (workflow cockpit) must give a next step").toContain("next:");
  });

  it("/stop points somewhere when no turn is running", async () => {
    const controller: ChatTuiController = {
      start() {},
      stop() {},
      submit() {},
      interrupt() {},
      resolveApproval() {}
    };
    const app = render(<ChatApp controller={controller} initialStatus={IDLE_STATUS} columns={120} />);
    await submitSlashLine(app.stdin, app.lastFrame, "/stop");
    await vi.waitFor(() => expect(app.lastFrame() ?? "").toContain("Nothing to stop."));
    expect(app.lastFrame() ?? "", "/stop must give a next step").toContain("/tasks shows what runs in the background");
  }, 30_000);
});

function operatorWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "operator steering integration work",
      signalCount: 3,
      signals: ["operator", "goal", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-operator-control",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /fast status --json and /goal before claiming operator steering readiness."]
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
