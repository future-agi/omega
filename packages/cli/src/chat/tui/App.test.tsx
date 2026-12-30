import { EMPTY_WHILE_IT_WORKS, messageBoxNote, messageBoxText } from "./message-box.test-helper.js";
import { surfaceEdge, surfacePad, surfaceWidth } from "./page.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { readTuiExitEpilogue, SAVE_DID_NOT_FINISH } from "./exit-epilogue.js";
import { ChatApp, IDLE_CTRL_C_EXIT_WINDOW_MS } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { createTuiTurnQueue, type TuiTurnQueue } from "./turn-queue.js";
import { clearViewOnlyReceipt } from "../transcript-deletion-copy.js";
import type { RunningProcess } from "../process-registry.js";
import {
  createSteerRegistry,
  formatSteerRegisteredReceipt,
  formatSteerIdleNotice,
  type SteerTarget,
  type TuiSteerAck,
} from "../steer-delivery.js";
import { foldSocietyTree } from "../../society/fold-tree.js";
import type { TuiStatus, ChatTuiController, TuiEventHandlers, TuiMessage } from "./types.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import { allSlashCommandEntries } from "./slash.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import { bindLiveChatSession } from "../session-switch.js";
import type { ReusableLoginVendor } from "../reusable-login.js";

/**
 * A test must never read the developer's real home. `~/.codex/auth.json` exists on many developer
 * machines, and its presence reorders the login menu — so an unpinned suite would mean different
 * things by the same digit key depending on who ran it. The probe itself has its own dedicated unit
 * tests (`reusable-login.test.ts`) against temp homes, and the DETECTED path has an explicit App
 * test below that injects the probe, so nothing here is left uncovered.
 */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

/**
 * Deterministic "no coding-agent login is saved on this machine" probe. Tests must never read the
 * real home: `~/.codex/auth.json` exists on a lot of developer machines, and its presence reorders
 * the auth menu — which would silently change what digit keys mean, on some machines only.
 */
const NO_SAVED_LOGIN = (): readonly ReusableLoginVendor[] => [];
import {
  buildTrustCeremony,
  directoryTrustAllowsRelaxations,
  resolveDirectoryTrust,
  shouldRunDirectoryTrustCeremony,
} from "../directory-trust.js";

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const STATUS: TuiStatus = {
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

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const pause = (ms = 40): Promise<void> => new Promise((r) => setTimeout(r, ms));
const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function createBackendSlashProbeController(input: {
  readonly onDispatchSlash?: (line: string, handlers: TuiEventHandlers) => void;
} = {}): ChatTuiController & { readonly submitted: ReturnType<typeof vi.fn>; readonly dispatched: readonly string[] } {
  let handlers: TuiEventHandlers | undefined;
  const submitted = vi.fn();
  const dispatched: string[] = [];
  const controller: ChatTuiController & { readonly submitted: ReturnType<typeof vi.fn>; readonly dispatched: readonly string[] } = {
    submitted,
    dispatched,
    start(h) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {
      handlers = undefined;
    },
    submit: submitted,
    interrupt() {
      handlers?.onStatus({ statusLabel: "interrupted", busy: false });
    },
    resolveApproval() {
      handlers?.onStatus({ statusLabel: "ready", busy: false });
    }
  };
  if (input.onDispatchSlash !== undefined) {
    controller.dispatchSlash = (line: string) => {
      const h = handlers;
      if (h === undefined) {
        return;
      }
      dispatched.push(line);
      input.onDispatchSlash?.(line, h);
    };
  }
  return controller;
}

function workflowReceipt(overrides: Partial<ChatWorkflowTurnReceipt> = {}): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "complex implementation",
      signalCount: 2,
      signals: ["multi-file", "society"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    taskTreeRoute: "auto",
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      taskTree: {
        expected: true,
        toolCalled: true,
        phase: "drive",
        stopReason: "background-started",
        dispatchStartedCount: 1,
        driveStepCount: 1,
      },
    },
    ...overrides,
  };
}

/**
 * Robustly type a slash line into the composer and submit it, waiting for each ACTUAL state transition rather
 * than fixed sleeps (the latter flake under full-suite load — Ink batches stdin). Steps: composer shows the text
 * → Esc dismisses the slash dropdown (its footer goes) → Enter submits the raw line.
 */
async function submitSlashLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line.trimEnd()));
  await settleInkInput();
  // Esc closes the slash panel the line opened (every panel's footer ends "· esc" / "· esc dismiss").
  // With no panel on screen nothing owns the key, and an idle Esc clears the draft like any other
  // (flow-slash-discovery), so it is pressed only over a panel. The panel paints a frame after the text.
  await new Promise((resolve) => setTimeout(resolve, 60));
  if (/(?:· esc(?: dismiss)?|Esc back)[\s─…╯│]*$/mu.test(lastFrame() ?? "")) {
    stdin.write(String.fromCharCode(27)); // Esc dismisses the slash menu
  }
  await vi.waitFor(() => {
    const frame = lastFrame() ?? "";
    // Menu-open footers say "run command" / "run typed". Once dismissed only the two rows at the bottom are left, or, while a turn runs, the running rows name the keys — the dismissing Esc never stops the turn itself.
    expect(frame).not.toMatch(/esc dismiss|Enter (?:chooses|sends)/iu);
  });
  await settleInkInput();
  // The product decodes ESC-then-CR arriving within COMPOSER_ALT_ENTER_MS as ⌥⏎ — a NEWLINE, not a
  // submit — because that is exactly how a live PTY delivers Option+Enter (Composer.tsx
  // `pendingAltEnterAt`). Writing the two bytes back-to-back here therefore typed ⌥⏎ and left the line
  // sitting in the composer, so the assertions downstream were waiting on a submit that never happened.
  // Wait out the coalescing window so the Enter is read as its own keypress.
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  stdin.write("\r"); // Enter → submit the raw line
}

/** In the panel of what runs: Enter on the marked one, then "Stop it". */
async function stopMarked(stdin: { write(keys: string): void }, lastFrame: () => string | undefined): Promise<void> {
  await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/❯ \S+ \[/u)); // the first row gets the mark a moment after it is drawn
  stdin.write("\r");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Stop it"));
  for (let at = 0; at < 3 && !/❯ Stop it/u.test(lastFrame() ?? ""); at += 1) {
    stdin.write("\u001b[B");
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  expect(lastFrame() ?? "").toMatch(/❯ Stop it/u);
  stdin.write("\r");
}

describe("ChatApp (Ink integration)", () => {
  it("renders authoritative managed run resources and routes managed controls", async () => {
    const controlManagedTask = vi.fn(async (action: "pause" | "resume" | "stop" | "cancel") => ({
      ok: true,
      action,
      note: `managed ${action} confirmed`
    }));
    const controller: ChatTuiController = {
      start(handlers) {
        handlers.onStatus({
          managed: {
            transport: "managed",
            runStatus: "active",
            phase: "executing",
            currentTool: "browser_open",
            browser: { label: "Browser", href: "https://managed.example/browser" },
            artifacts: [{ id: "artifact-1", label: "report.json", sha256: "a".repeat(64), href: "https://managed.example/files/artifact-1" }],
            taskTree: { label: "Task tree", href: "https://managed.example/tree", integrity: "complete" },
            evidence: { label: "Evidence", href: "https://managed.example/evidence", verified: true }
          }
        });
      },
      stop() {},
      submit() {},
      interrupt() {},
      resolveApproval() {},
      controlManagedTask
    };
    const first = render(<ChatApp controller={controller} initialStatus={STATUS} columns={120} />);
    await vi.waitFor(() => {
      const frame = first.lastFrame() ?? "";
      expect(frame).toContain("managed · active · executing");
      expect(frame).toContain("tool · browser_open");
      expect(frame).toContain("https://managed.example/browser");
      expect(frame).toContain("report.json");
      expect(frame).toContain("Task tree · complete");
      expect(frame).toContain("Evidence · verified");
    });
    await submitSlashLine(first.stdin, first.lastFrame, "/pause ");
    await vi.waitFor(() => expect(controlManagedTask).toHaveBeenCalledWith("pause"));
    first.unmount();
    const resume = render(<ChatApp controller={controller} initialStatus={STATUS} columns={120} />);
    await submitSlashLine(resume.stdin, resume.lastFrame, "/resume");
    await vi.waitFor(() => expect(controlManagedTask).toHaveBeenCalledWith("resume"));
    resume.unmount();
    for (const [command, action] of [["/stop", "stop"], ["/cancel", "cancel"]] as const) {
      const next = render(<ChatApp controller={controller} initialStatus={STATUS} columns={120} />);
      await vi.waitFor(() => expect(next.lastFrame() ?? "").toContain("managed · active · executing"));
      await submitSlashLine(next.stdin, next.lastFrame, command);
      await vi.waitFor(() => expect(controlManagedTask).toHaveBeenCalledWith(action));
      next.unmount();
    }
    await vi.waitFor(() => expect(controlManagedTask.mock.calls.map(([action]) => action)).toEqual(["pause", "resume", "stop", "cancel"]));
  });

  it("stages and removes managed attachment ids through the composer without affecting local controllers", async () => {
    let handlers: Parameters<ChatTuiController["start"]>[0] | undefined;
    let pending: readonly { itemId: string }[] = [];
    const setManagedAttachments = vi.fn((next: readonly { itemId: string }[]) => {
      pending = next;
      handlers?.onStatus({ managed: { transport: "managed", artifacts: [], pendingAttachments: pending, attachmentManifest: [], sources: [] } });
      return pending;
    });
    const controller: ChatTuiController = {
      start(nextHandlers) {
        handlers = nextHandlers;
        nextHandlers.onStatus({ managed: { transport: "managed", artifacts: [], pendingAttachments: [], attachmentManifest: [], sources: [] } });
      },
      stop() {},
      submit() {},
      interrupt() {},
      resolveApproval() {},
      setManagedAttachments
    };
    const app = render(<ChatApp controller={controller} initialStatus={STATUS} columns={120} />);

    await submitSlashLine(app.stdin, app.lastFrame, "/attach library-a");
    await vi.waitFor(() => expect(app.lastFrame() ?? "").toContain("attachment staged · library-a"));
    await submitSlashLine(app.stdin, app.lastFrame, "/attach remove library-a");
    await vi.waitFor(() => expect(app.lastFrame() ?? "").toContain("managed attachments cleared."));
    expect(setManagedAttachments.mock.calls.map(([value]) => value)).toEqual([
      [{ itemId: "library-a" }],
      []
    ]);
    app.unmount();
  });

  it("assigns stable unique transcript keys when a controller repeats an error-shaped id", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const controller: ChatTuiController = {
      start(handlers) {
        handlers.onMessage({ id: "sys-0", role: "system", text: "Error: recursivelyTraversePassiveMountEffects (first)" });
        handlers.onMessage({ id: "sys-0", role: "system", text: "Error: recursivelyTraversePassiveMountEffects (second)" });
      },
      stop() {},
      submit() {},
      interrupt() {},
      resolveApproval() {}
    };
    try {
      const { lastFrame } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second"));
      expect(error.mock.calls.flat().join(" ")).not.toContain("same key");
    } finally {
      error.mockRestore();
    }
  });

  it("renders the full layout: branding, composer, status bar", () => {
    const controller = createMockTuiController({ schedule: () => {} });
    const { lastFrame } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/^ *Omega in \S/u);      // the first line of a chat
    expect(frame).toContain("Opus 4.8");          // the model, as people say it
    expect(frame).toContain("What should we do?");       // composer placeholder
  });

  it("shows ONE plain settled line for a routed turn, with /verbose too", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={{ ...STATUS, workflowReceipt: workflowReceipt() }}
        columns={110}
      />
    );
    const frame = lastFrame() ?? "";
    // Default: no ops-console panel under the reply — just one plain line with one next command.
    expect(frame).not.toContain("◇ how this ran");
    expect(frame).toContain("the plan is not finished yet");
    expect(frame).not.toContain("task-tree");
    expect(frame).not.toContain("classifier");

    // No box of routes and receipts comes in its place: what ran stands in the rows below the message box.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/verbose on");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("output mode: verbose"));
    expect(lastFrame() ?? "").not.toContain("how this ran");
    expect(lastFrame() ?? "").toContain("the plan is not finished yet");
  });

  it("does not draw the settled line of an earlier plan under a message that failed", async () => {
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start(h) { handlers = h; h.onStatus({ statusLabel: "ready", busy: false }); },
      stop() { handlers = undefined; },
      submit() {},
      interrupt() {},
      resolveApproval() {},
    };
    const { lastFrame } = render(<ChatApp controller={controller} initialStatus={{ ...STATUS, workflowReceipt: workflowReceipt() }} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("the plan is not finished yet"));
    handlers!.onStatus({ busy: true, statusLabel: "thinking" });
    await pause(60);
    handlers!.onMessage({ id: "sys-1", role: "system", text: "Message failed.\n[TUI-TURN-001]" });
    handlers!.onStatus({ busy: false, statusLabel: "failed" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    expect(lastFrame() ?? "").toContain("This message broke off, and Omega does not know why");
    expect(lastFrame() ?? "").not.toContain("the plan is not finished yet");
  });

  it("keeps model-steering receipts out of the compact transcript; /verbose shows them", async () => {
    // Measured in the real TUI: "Completion gate: …", "Tool repetition guard: …" and "Source diversity
    // warning: …" rendered between tool cards in the default compact mode.
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start(h) { handlers = h; h.onStatus({ statusLabel: "ready", busy: false }); },
      stop() { handlers = undefined; },
      submit() {},
      interrupt() {},
      resolveApproval() {},
    };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    handlers!.onMessage({ id: "gate-1", role: "system", text: "Completion gate: first workspace edit recorded", verboseOnly: true });
    handlers!.onMessage({ id: "note-1", role: "system", text: "plain operator notice" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("plain operator notice"));
    expect(lastFrame() ?? "").not.toContain("Completion gate");

    await submitSlashLine(stdin, lastFrame, "/verbose on");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("output mode: verbose"));
    handlers!.onMessage({ id: "guard-1", role: "system", text: "Tool repetition guard: revisited 3 times", verboseOnly: true });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Tool repetition guard"));
  });

  it("coalesces a burst of stream deltas into a few renders and keeps event order", async () => {
    // Every delta used to be its own reducer dispatch and a full App re-render (and reasoning added a
    // thinking + status frame per token). A fast model streams hundreds of tiny deltas per second.
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start(h) { handlers = h; h.onStatus({ statusLabel: "ready", busy: false }); },
      stop() { handlers = undefined; },
      submit() {},
      interrupt() {},
      resolveApproval() {},
    };
    const { lastFrame, frames } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    handlers!.onStatus({ busy: true, statusLabel: "thinking" });
    await pause(60);
    const before = frames.length;
    const began = performance.now();
    // Provider chunks arrive in separate macrotasks (socket reads), so no framework batching applies.
    for (let index = 0; index < 200; index += 1) {
      handlers!.onThinking({ text: `reasoning ${index}`, streaming: true });
      handlers!.onStatus({ statusLabel: `phrase ${index}` });
      handlers!.onStreamDelta(index % 20 === 19 ? "w\n" : "w");
      await settleInkInput();
    }
    await pause(120);
    // One render per chunk or more (200) before batching. Now at most about 60 a second, so a slow machine counts more of them.
    const seconds = (performance.now() - began) / 1_000;
    expect(frames.length - before, `${seconds} s`).toBeLessThan(40 + 65 * seconds);
    expect(lastFrame() ?? "").toContain("wwwwwwwwwwwwwwwwwww");
    // Order still holds: a narration segment settled as an assistant message right after pending
    // deltas must clear them — never leave the same text live below the settled copy.
    handlers!.onStreamDelta("SEG_NEEDLE\n");
    handlers!.onMessage({ id: "a-seg", role: "assistant", text: "SEG_NEEDLE" });
    handlers!.onStreamEnd();
    handlers!.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("SEG_NEEDLE"));
    await pause(80);
    expect((lastFrame() ?? "").split("SEG_NEEDLE").length - 1).toBe(1);
  });

  it("suppresses the run panel for a PLAIN turn even under /verbose (nothing ran to report)", async () => {
    // A trivial "hello"-style turn: direct route, no tools, no plan, no agents. The "how this ran"
    // panel is pure noise here (route auto·auto, 0 signals, plan not expected), so it must NOT render
    // even after /verbose — verbose controls DETAIL when a turn did something, not inventing a report.
    const plainReceipt = workflowReceipt({
      routeMode: "auto",
      source: "auto",
      classifier: { route: "direct", reason: "simple turn", signalCount: 0, signals: [] },
      routeControl: false,
      execution: { modelTurn: true, taskTree: { expected: false, toolCalled: false } },
    });
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={{ ...STATUS, workflowReceipt: plainReceipt }} columns={110} />
    );
    // Default (non-verbose): no panel and no settled line for a plain answer.
    expect(lastFrame() ?? "").not.toContain("◇ how this ran");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/verbose on");
    // Even after opting into verbose, a plain turn stays silent — no run panel.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("verbose"));
    expect(lastFrame() ?? "").not.toContain("◇ how this ran");
  });

  it("flags an unknown /model <name> before opening the picker", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/model gpt-9");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("\"gpt-9\" isn't a known model"));
  });

  it("renders full command-center help from the loaded slash catalog", async () => {
    await allSlashCommandEntries();
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    await submitSlashLine(stdin, lastFrame, "/help");
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      // The curated one-screen help: plain-word sections with the everyday commands.
      expect(frame).toContain("Work with agents");
      expect(frame).toContain("/undo");
      expect(frame).toContain("/model");
      expect(frame).toContain("/login");
    });
    for (let row = 0; row < 40 && !(lastFrame() ?? "").includes("/help all"); row += 1) {
      stdin.write("\u001b[B");
      await tick();
    }
    expect(lastFrame() ?? "").toContain("/help all");
  }, 10000);

  it("renders the workflow route guide from the live slash path", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={120} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    await submitSlashLine(stdin, lastFrame, "/workflow");

    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("workflow routing");
      expect(frame).toContain("full Omega: /workflow organism");
      expect(frame).toContain("organism full Omega task tree");
      expect(frame).toContain("continue parked work: /task-tree drive --route elastic");
      expect(frame).not.toContain("continue parked work: /task-tree drive --route auto");
    });
  });

  it("renders workflow readiness in the overview card", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={{ ...STATUS, workflowReceipt: workflowReceipt() }}
        columns={130}
      />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    await submitSlashLine(stdin, lastFrame, "/overview");

    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("Omega");
      expect(frame).toContain("routing");
      expect(frame).toContain("last turn: in progress · /workflow elastic");
      expect(frame).toContain("tasks");
      expect(frame).not.toContain("distribute");
    });
  });

  it("fills argument-taking palette commands into the composer instead of submitting them", async () => {
    await allSlashCommandEntries();
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    stdin.write("\x10"); // Ctrl-P opens the command palette.
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Commands +1 to \d+ of \d+/u));
    stdin.write("review");
    // Wait for the palette's own search line and selected row: the header shows the folder, and in a checkout
    // such as ~/work/review-x it contains "/review" before the search has been applied.
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("Search: review▏");
      expect(frame).toContain("❯ /review ");
    });
    stdin.write("\r");

    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toMatch(/^[ │]*(?:You +)?\/review /mu);
      expect(frame).toContain("Enter sends · Esc back"); // the command is filled in, not sent
      expect(frame).not.toContain("streamed");
    });
  });

  it("shows the onboarding wizard when launched with onboarding", () => {
    const controller = createMockTuiController({ schedule: () => {} });
    const { lastFrame } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    // The wizard renders model options it received from the controller's start().
    expect(lastFrame() ?? "").toMatch(/Anthropic|setup|model/i);
  });

  const WAYS = "Connect a model";
  const FIELD = "Enter saves · Esc back";
  /** The ways to connect opened by themselves: a key counts once they could be read. */
  const waysReadable = () => new Promise((resolve) => setTimeout(resolve, 700));

  it("a first start with nothing connected opens the ways to connect, and nothing is chosen for the person", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const completeOnboarding = vi.fn(() => ({
      ok: true as const,
      backend: "anthropic",
      model: "claude-opus-4-8",
      completedAt: "2026-06-29T00:00:00.000Z",
    }));
    const controller = {
      ...base,
      start(h: TuiEventHandlers) {
        h.onModelOptions([
          { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" },
        ]);
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      completeOnboarding,
    };
    const { lastFrame, unmount } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await waysReadable();
    expect(lastFrame() ?? "").toContain("❯ ChatGPT");
    expect(lastFrame() ?? "").not.toContain("step 1/");
    expect(completeOnboarding).not.toHaveBeenCalled();
    unmount();
  });

  it("WOW-5 — a detected Codex login stands on top and is marked, and claims no other login", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const loginReuse = vi.fn(async () => ({ ok: true as const, vendor: "openai" }));
    const completeOnboarding = vi.fn(() => ({
      ok: true as const,
      backend: "openai",
      model: "gpt-5.6-terra",
      completedAt: "2026-06-29T00:00:00.000Z",
    }));
    const controller = {
      ...base,
      start(h: TuiEventHandlers) {
        h.onModelOptions([
          { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.6-terra", configured: true, via: "connect" },
        ]);
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      loginReuse,
      completeOnboarding,
    };
    const { lastFrame, stdin, unmount } = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        onboarding
        autoOpenLoginMenu
        columns={100}
        detectReusableLogins={() => ["codex"] as const}
      />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/❯ Codex login +found on this computer: your ChatGPT plan/u));
    expect(lastFrame() ?? "").not.toContain("Copilot login");
    await waysReadable();
    stdin.write("4"); // API key, whatever was found
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(FIELD));
    expect(loginReuse).not.toHaveBeenCalled();
    expect(completeOnboarding).not.toHaveBeenCalled();
    unmount();
  });

  it("starts with the found sign-in that was picked; nothing is read before that Enter", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const loginReuse = vi.fn(async () => ({ ok: true as const, vendor: "openai" }));
    const completeOnboarding = vi.fn(() => ({ ok: true as const, backend: "openai", model: "gpt-5.6-terra", completedAt: "2026-06-29T00:00:00.000Z" }));
    const controller = {
      ...base,
      start(h: TuiEventHandlers) {
        h.onModelOptions([{ vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.6-terra", configured: true, via: "connect" }]);
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      loginReuse,
      completeOnboarding,
    };
    const { lastFrame, stdin, unmount } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={100} detectReusableLogins={() => ["codex", "claude-code"] as const} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/❯ Codex login [^]*Claude Code login /u));
    await waysReadable();
    expect(loginReuse).not.toHaveBeenCalled();
    stdin.write("\r");
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Signed in to ChatGPT, with your Codex login."));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI is connected."));
    expect(loginReuse).toHaveBeenCalledTimes(1);
    expect(loginReuse).toHaveBeenCalledWith(["codex"]);
    await waysReadable();
    expect(completeOnboarding).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(completeOnboarding).toHaveBeenCalledWith("openai", "gpt-5.6-terra"));
    unmount();
  });

  it("never shows a key pasted at the ways to connect, or right behind the digit of the key field", async () => {
    const pasted = `test-key-${"x1".repeat(12)}`;
    const base = createMockTuiController({ schedule: () => {} });
    const loginReuse = vi.fn(async () => ({ ok: true as const, vendor: "openai" }));
    const loginApiKey = vi.fn(async () => ({ ok: false as const, reason: "not in this test" }));
    const controller = {
      ...base,
      start(h: TuiEventHandlers) {
        h.onModelOptions([{ vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.6-terra", configured: false, via: "none" }]);
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      loginReuse,
      loginApiKey,
    };
    const open = async () => {
      const app = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={100} detectReusableLogins={() => ["codex"] as const} />);
      await vi.waitFor(() => expect(app.lastFrame() ?? "").toContain("❯ Codex login"));
      await waysReadable();
      return app;
    };
    const first = await open();
    first.stdin.write(`\u001b[200~${pasted}\u001b[201~`);
    await vi.waitFor(() => expect(first.lastFrame() ?? "").toContain("•")); // the hidden field has it
    expect(loginReuse).not.toHaveBeenCalled();
    await waysReadable();
    first.stdin.write("\u001b"); // one step back: the ways to connect
    await vi.waitFor(() => expect(first.lastFrame() ?? "").toContain("❯ API key"));
    await waysReadable();
    first.stdin.write("\u001b"); // and the message box
    await vi.waitFor(() => expect(first.lastFrame() ?? "").toMatch(/What should we do\?|First connect a model/u));
    expect(first.frames.join("\n")).not.toContain(pasted);
    first.unmount();

    const second = await open();
    second.stdin.write("4"); // API key, whatever was found
    second.stdin.write(`\u001b[200~${pasted}\u001b[201~`);
    await vi.waitFor(() => expect(second.lastFrame() ?? "").toContain("•"));
    await settleInkInput();
    expect(second.frames.join("\n")).not.toContain(pasted);
    expect(loginReuse).not.toHaveBeenCalled();
    expect(loginApiKey).not.toHaveBeenCalled();
    second.unmount();
  });

  it("a message typed at the ways to connect uses no found sign-in with its Enter, and waits in the message box", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const loginReuse = vi.fn(async () => ({ ok: true as const, vendor: "openai" }));
    const controller = {
      ...base,
      start(h: TuiEventHandlers) {
        h.onModelOptions([{ vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.6-terra", configured: false, via: "none" }]);
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      loginReuse,
    };
    const { lastFrame, stdin, unmount } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={100} detectReusableLogins={() => ["codex"] as const} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Codex login"));
    await waysReadable();
    for (const key of [..."3 bugs to fix", "\r"]) {
      stdin.write(key);
      await settleInkInput();
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Your message goes out after this."));
    await waysReadable();
    stdin.write("\u001b");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("3 bugs to fix"));
    expect(loginReuse).not.toHaveBeenCalled();
    unmount();
  });

  it("onboarding can use a found Copilot login", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const loginReuse = vi.fn(async () => ({ ok: true as const, vendor: "openai" })); // a Codex login; a Claude Code login is never reused
    const completeOnboarding = vi.fn(() => ({
      ok: true as const,
      backend: "openai",
      model: "gpt-5.6-terra",
      completedAt: "2026-06-29T00:00:00.000Z",
    }));
    const controller = {
      ...base,
      start(h: TuiEventHandlers) {
        h.onModelOptions([
          { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.6-terra", configured: true, via: "connect" },
        ]);
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      loginReuse,
      completeOnboarding,
    };
    const { lastFrame, stdin, unmount } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={100} detectReusableLogins={() => ["github-copilot"] as const} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ GitHub Copilot login"));
    await waysReadable();
    stdin.write("\r"); // it is marked
    await vi.waitFor(() => expect(loginReuse).toHaveBeenCalledWith(["github-copilot"]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("OpenAI is connected."));
    await waysReadable();
    stdin.write("\r");
    await vi.waitFor(() => expect(completeOnboarding).toHaveBeenCalledWith("openai", "gpt-5.6-terra"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ GPT 5.6 Terra answers"));
    unmount();
  });

  it("onboarding keeps stray digits past the offered rows as typing without starting OAuth", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const loginOAuth = vi.fn(async () => ({ ok: true as const, vendor: "openai" }));
    const completeOnboarding = vi.fn(() => ({
      ok: true as const,
      backend: "openai",
      model: "gpt-5.6-terra",
      completedAt: "2026-06-29T00:00:00.000Z",
    }));
    const controller = {
      ...base,
      start(h: TuiEventHandlers) {
        h.onModelOptions([
          { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.6-terra", configured: true, via: "connect" },
        ]);
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      loginOAuth,
      completeOnboarding,
    };
    const { lastFrame, stdin, unmount } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await waysReadable();
    stdin.write("9");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What you type is your message. Enter sends it."));
    expect(loginOAuth).not.toHaveBeenCalled();
    expect(completeOnboarding).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").not.toContain("setup complete");
    unmount();
  });

  it("the Anthropic Console choice opens the Anthropic Console and then the API-key entry", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const loginOAuth = vi.fn(async () => ({ ok: true as const, vendor: "anthropic" }));
    const openAnthropicConsole = vi.fn(async () => ({ url: "https://platform.claude.com/settings/keys" }));
    const controller = { ...base, loginOAuth, openAnthropicConsole };
    const { lastFrame, stdin, unmount } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await waysReadable();
    stdin.write("7");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Another service with its own address"));
    await pause();
    stdin.write("console");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Anthropic Console"));
    stdin.write("\r");

    await vi.waitFor(() => expect(openAnthropicConsole).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(FIELD));
    expect(loginOAuth).not.toHaveBeenCalled();
    unmount();
  });

  it("saving an API key from onboarding completes setup in one flow", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const loginApiKey = vi.fn(async () => ({ ok: true as const, vendor: "anthropic" }));
    const completeOnboarding = vi.fn(() => ({
      ok: true as const,
      backend: "anthropic",
      model: "claude-opus-4-8",
      completedAt: "2026-06-29T00:00:00.000Z",
    }));
    const controller = {
      ...base,
      start(h: TuiEventHandlers) {
        h.onModelOptions([
          { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
        ]);
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      loginApiKey,
      completeOnboarding,
    };
    const { lastFrame, stdin, unmount } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await waysReadable();
    stdin.write("4"); // API key
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(FIELD));
    stdin.write("sk-ant-test");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    await waysReadable(); // the menu opened by itself, so Enter saves only when it does not come with other keys
    stdin.write("\r");

    await vi.waitFor(() => expect(loginApiKey).toHaveBeenCalledWith("anthropic", "sk-ant-test", expect.anything()));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Anthropic is connected."));
    await waysReadable();
    expect(completeOnboarding).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(completeOnboarding).toHaveBeenCalledWith("anthropic", "claude-opus-4-8"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ Opus 4.8 answers"));
    unmount();
  });

  it("an API key the controller did not store shows its notice as it is, and setup is not completed", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const notice = "anthropic API key not stored: Omega's credential store holds a Claude subscription token.";
    const loginApiKey = vi.fn(async () => ({ ok: false as const, vendor: "anthropic", reason: "held", notice }));
    const completeOnboarding = vi.fn(() => ({ ok: true as const, backend: "anthropic", model: "claude-opus-4-8", completedAt: "2026-06-29T00:00:00.000Z" }));
    const controller = { ...base, loginApiKey, completeOnboarding };
    const { lastFrame, stdin, unmount } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding autoOpenLoginMenu columns={200} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await waysReadable();
    stdin.write("4"); // API key
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(FIELD));
    stdin.write("sk-ant-test");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    await waysReadable(); // the menu opened by itself, so Enter saves only when it does not come with other keys
    stdin.write("\r");

    await vi.waitFor(() => expect(loginApiKey).toHaveBeenCalledWith("anthropic", "sk-ant-test", expect.anything()));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(notice));
    expect(completeOnboarding).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").not.toContain("setup complete");
    unmount();
  });

  it("picking a guided onboarding model completes setup through the controller", async () => {
    const base = createMockTuiController({ schedule: () => {} });
    const completeOnboarding = vi.fn(() => ({
      ok: true as const,
      backend: "anthropic",
      model: "claude-opus-4-8",
      completedAt: "2026-06-29T00:00:00.000Z",
    }));
    const controller = { ...base, completeOnboarding };
    const { lastFrame, stdin, unmount } = render(<ChatApp controller={controller} initialStatus={STATUS} onboarding columns={100} detectReusableLogins={NO_SAVED_LOGIN} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("step 1/6"));
    await settleInkInput();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("is connected."));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    stdin.write("\r");

    await vi.waitFor(() => expect(completeOnboarding).toHaveBeenCalledWith("anthropic"));
    unmount();
  });

  // Finding 27 — W1-11's decline must stick on the FINISH path too: a keyless user who advances the
  // guided steps with `s` and leaves via Enter on the last step gets setup.dismissedAt persisted, so
  // the wizard never re-opens on every launch (the exact reopen loop the packet was shipped to kill).
  it("finding 27 — finishing the wizard on the last step persists the dismissal (keyless finish sticks)", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-app-finish-"));
    try {
      const base = createMockTuiController({ schedule: () => {} });
      const controller = {
        ...base,
        start(h: TuiEventHandlers) {
          h.onModelOptions([
            { vendor: "anthropic", label: "Anthropic", defaultModel: "claude-opus-4-8", configured: false, via: "none" },
          ]);
          h.onStatus({ statusLabel: "ready", busy: false });
        },
      };
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} onboarding columns={100}
          workspaceRoot={ws} env={{ OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("step 1/6"));
      await settleInkInput();
      for (let step = 2; step <= 6; step += 1) {
        stdin.write("S"); // uppercase: lowercase s is TEXT (it occurs in ordinary prose)
        await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter skips this step"));
        stdin.write("\r"); // `S` only arms; Enter confirms
        await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`step ${step}/6`));
      }
      stdin.write("\r"); // Enter on the last step → finish (the finding's exact exit)
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("won't auto-open again"));
      const raw = JSON.parse(readFileSync(path.join(ws, ".omega", "chat.config.json"), "utf8")) as {
        setup?: { dismissedAt?: unknown };
        chat?: { setup?: { dismissedAt?: unknown } };
      };
      const dismissedAt = raw.setup?.dismissedAt ?? raw.chat?.setup?.dismissedAt;
      expect(typeof dismissedAt).toBe("string"); // the decline is durable → entry.tsx never auto-opens again
      unmount();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  // Finding 22 — "(saved)" keyed on store TYPE lied when the write failed. The suffix now follows
  // the actual write outcome: an unwritable OMEGA_HOME gets an honest "couldn't save" note.
  it("finding 22 — '/theme nebula' with an unwritable OMEGA_HOME never prints '(saved)'", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-app-prefs-"));
    try {
      const blocker = path.join(dir, "blocker");
      writeFileSync(blocker, "file, not a dir"); // OMEGA_HOME under a FILE → every preference write fails
      const controller = createMockTuiController({ schedule: () => {} });
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100}
          workspaceRoot={dir} env={{ OMEGA_HOME: path.join(blocker, "home") } as NodeJS.ProcessEnv} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await submitSlashLine(stdin, lastFrame, "/theme nebula");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("theme → nebula (couldn't save — session only)"));
      expect(lastFrame() ?? "").not.toContain("(saved)");
      unmount();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finding 22 — '/theme nebula' prints '(saved)' when the durable write actually lands", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-app-prefs-ok-"));
    try {
      const controller = createMockTuiController({ schedule: () => {} });
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100}
          workspaceRoot={dir} env={{ OMEGA_HOME: path.join(dir, "omega-home") } as NodeJS.ProcessEnv} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await submitSlashLine(stdin, lastFrame, "/theme nebula");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("theme → nebula (saved)"));
      // The receipt is TRUE: the next launch's store sees the theme.
      const raw = JSON.parse(readFileSync(path.join(dir, "omega-home", "tui-preferences.json"), "utf8")) as { theme?: string };
      expect(raw.theme).toBe("nebula");
      unmount();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // W4-02 — bare `/theme` opens the live-preview configurator (not the old textual list); Enter keeps
  // the highlighted (current) theme, persists it, and prints the same "(saved)" receipt.
  it("W4-02 — bare /theme opens the live-preview configurator; Enter keeps + saves the highlighted theme", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-app-cfg-"));
    try {
      const controller = createMockTuiController({ schedule: () => {} });
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100}
          workspaceRoot={dir} env={{ OMEGA_HOME: path.join(dir, "omega-home") } as NodeJS.ProcessEnv} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await submitSlashLine(stdin, lastFrame, "/theme");
      await vi.waitFor(() => {
        const f = lastFrame() ?? "";
        expect(f).toContain("Colours");
        expect(f).toContain("The screen shows each one while you look.");
      });
      stdin.write("\r"); // Enter keeps the highlighted (current) theme: `auto`, a fresh install's default (X02)
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("theme → auto (saved)"));
      const raw = JSON.parse(readFileSync(path.join(dir, "omega-home", "tui-preferences.json"), "utf8")) as { theme?: string };
      expect(raw.theme).toBe("auto");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?")); // composer back (overlay closed)
      unmount();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // W4-02 — Esc restores the value active at open and never persists (and leaves no line behind).
  it("W4-02 — Esc in the /theme configurator restores the prior value and saves nothing", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-app-cfg-esc-"));
    try {
      const controller = createMockTuiController({ schedule: () => {} });
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100}
          workspaceRoot={dir} env={{ OMEGA_HOME: path.join(dir, "omega-home") } as NodeJS.ProcessEnv} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      await submitSlashLine(stdin, lastFrame, "/theme");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("The screen shows each one while you look."));
      await new Promise((r) => setTimeout(r, 80)); // let the overlay's useInput settle before the Esc key
      stdin.write(String.fromCharCode(27)); // Esc → restore
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      expect(lastFrame() ?? "").not.toContain("unchanged");
      expect(lastFrame() ?? "").not.toContain("(saved)");
      // Nothing was persisted — the prefs file has no theme key (or none at all).
      const prefsPath = path.join(dir, "omega-home", "tui-preferences.json");
      if (existsSync(prefsPath)) {
        const raw = JSON.parse(readFileSync(prefsPath, "utf8")) as { theme?: string };
        expect(raw.theme).toBeUndefined();
      }
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?")); // composer back
      unmount();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drives a turn through the app input: the user message is echoed EXACTLY once (no double echo)", async () => {
    // Immediate scheduler so the scripted stream resolves synchronously on the microtask queue.
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?")); // Ink ready
    stdin.write("hello there");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello there")); // typed into the composer
    stdin.write("\r"); // submit → App local-echoes the line into the transcript, then runs the turn
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("streamed")); // assistant reply rendered
    const frame = lastFrame() ?? "";
    // The App is the SOLE echo source: the controller must NOT also echo the user message (that was a double echo).
    expect(frame.split("hello there").length - 1).toBe(1);
    expect(frame).toContain("streamed");
  });

  it("/new starts a FRESH backend session (the line-mode /new path) and clears the local transcript", async () => {
    const controller = createBackendSlashProbeController({
      onDispatchSlash: (line, h) => {
        if (line === "/new") {
          h.onMessage({ id: "cmd-new", role: "system", text: "New chat context started. Project memory is preserved; this session transcript was reset." });
        }
      }
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/new");
    await vi.waitFor(() => {
      expect(controller.dispatched).toContain("/new"); // the real session reset, not just a wiped screen
      expect(lastFrame() ?? "").toContain("New chat context started");
    });
  });

  it("/new without a backend bridge falls back to a local clear with an honest note", async () => {
    const controller = createBackendSlashProbeController(); // no dispatchSlash
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/new");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("new chat started — transcript cleared (memory stays)."));
  });

  it("/clear wipes the screen AND leaves a receipt (a bare wipe read as a lost session)", async () => {
    const controller = createBackendSlashProbeController(); // no dispatchSlash
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/clear");
    // OMEGA-QA-045 — the old receipt said "transcript cleared — the conversation continues; /new
    // starts a fresh chat." The privacy screen pointed users here to DELETE stored history, and this
    // wording did nothing to correct that: `/history` still returned every message. The receipt now
    // states the scope and names the verb that really deletes. The behaviour this test guards — a
    // wipe that leaves a receipt rather than reading as a lost session — is unchanged.
    //
    // Asserted line by line: the receipt is longer than the 100-column frame and wraps, so a single
    // `toContain` on the whole sentence would fail on the wrap, not on the copy.
    await vi.waitFor(() => {
      expect(lastFrame() ?? "").toContain("The screen is empty again. The chat goes on, and nothing of it was deleted");
    });
    const cleared = lastFrame() ?? "";
    const joined = cleared.replace(/\s+/gu, " ");
    expect(joined).toContain("/delete confirm does that. /new starts a new chat.");
    // The receipt rendered here IS the shared copy, not a lookalike — so the privacy screen, line
    // mode and this surface cannot describe `/clear` differently again.
    for (const line of clearViewOnlyReceipt().split(". ").map((part) => part.trim()).filter((part) => part.length > 0)) {
      expect(joined).toContain(line.replace(/\.$/u, ""));
    }
    // The one thing it must never imply: that stored history is now gone.
    expect(cleared).not.toContain("transcript cleared —");
  });

  it("/cls clears the view locally — the backend receipt claimed a clear the TUI never performed", async () => {
    // f0004/f0021: /cls went to the backend clear-surface, whose screen mode only printed
    // "- screen cleared; session memory + transcript preserved -" while every earlier line stayed on screen.
    const controller = createBackendSlashProbeController({
      onDispatchSlash: (line, h) => {
        h.onMessage({ id: `cmd-${line}`, role: "system", text: line === "/cls" ? "- screen cleared; session memory + transcript preserved -" : `ran ${line}` });
      }
    });
    const { lastFrame, stdin, stdout } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/status");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("ran /status"));
    const framesBeforeCls = stdout.frames.length;
    await submitSlashLine(stdin, lastFrame, "/cls");
    await vi.waitFor(() => {
      expect(lastFrame() ?? "").toContain("The screen is empty again. The chat goes on, and nothing of it was deleted");
    });
    expect(controller.dispatched).toEqual(["/status"]);
    // The terminal really was cleared (the same erase-display + scrollback sequence /clear writes).
    expect(stdout.frames.slice(framesBeforeCls).some((frame) => frame.includes("\u001b[2J\u001b[3J"))).toBe(true);
    expect(lastFrame() ?? "").not.toContain("screen cleared; session memory + transcript preserved");
  });

  it("a refused model switch shows the REAL reason, not just a generic failure", async () => {
    // Audit: switchLiveModel returns a reason ("… is not configured; log in before switching to it.")
    // and the App used to throw it away. Drive the picker onto the UNCONFIGURED vendor and read the copy.
    // TUI-B06: a controller that can store a key opens the key field for that vendor instead
    // (App.model-binds.test.tsx); this one cannot, so the controller's own refusal is what is shown.
    const { loginApiKey: _loginApiKey, ...controller } = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    await settleInkInput();
    stdin.write("openai"); // not connected in the demo catalog: typing finds the company all the same
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/❯ OpenAI +needs a key/u));
    stdin.write("\r"); // the switch is attempted and refused
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      // (wrap-safe fragments: at 100 cols the sentence breaks across two lines)
      expect(frame).toContain("OpenAI is not configured");
      expect(frame).toContain("log in before");
      expect(frame.replace(/\s+/gu, " ")).toContain("switching to it.");
      expect(frame).not.toContain("TUI-PROVIDER-001");
    });
  });
});

describe("ChatApp — society mode (Phase F)", () => {
  it("does not expose explicit Society routing when the controller only supports managed delegation", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const {
      setSocietyMode: _setSocietyMode,
      setSocietyAuto: _setSocietyAuto,
      setSocietyElastic: _setSocietyElastic,
      setAddressee: _setAddressee,
      societyMode: _societyMode,
      societyRoutingMode: _societyRoutingMode,
      ...controller
    } = base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    await submitSlashLine(stdin, lastFrame, "/society-mode");

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("explicit Society routing is unavailable"));
    expect((lastFrame() ?? "").replace(/\s+/g, "")).toContain("managedrunsselectautonomousdelegationpertask");
    expect(lastFrame() ?? "").not.toContain("From now on a team works");
  });

  it("/society-mode toggles routing on and confirms it in the transcript", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?")); // Ink ready
    // Drive the App's REAL slash routing — the bare `/society` would hit the backend registry; `/society-mode`
    // is the TUI-native toggle. (Robust input via state-transition waits, not fixed sleeps.)
    await submitSlashLine(stdin, lastFrame, "/society-mode");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("From now on a team works"));
    expect(controller.societyMode?.()).toBe(true);
  });

  it("/society-mode auto enables the L4 dual-process gate (routing active, per-turn decision)", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/society-mode auto");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega decides for each message"));
    expect(controller.societyMode?.()).toBe(true); // routing active (gate decides per turn)
  });

  it("/society-mode elastic points at workflow elastic and task-tree proof", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={120} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    await submitSlashLine(stdin, lastFrame, "/society-mode elastic");

    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/\s+/gu, " ")).toContain("with more agents for more parts"));
    expect(controller.societyRoutingMode?.()).toBe("elastic");
  });

  it("/society-config shows workflow and task-tree inspection commands", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller: ChatTuiController = {
      ...base,
      societyConfig: () => ({ depth: 2, maxAgents: 6 }),
    };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={120} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    await submitSlashLine(stdin, lastFrame, "/society-mode elastic");
    await vi.waitFor(() => expect((lastFrame() ?? "").replace(/\s+/gu, " ")).toContain("with more agents for more parts"));
    await submitSlashLine(stdin, lastFrame, "/society-config");

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("society config"));
    expect(lastFrame() ?? "").toContain("routing: ELASTIC adaptive fork-join lane");
    expect(lastFrame() ?? "").toContain("full organism routes: /workflow elastic | /workflow society");
    expect(lastFrame() ?? "").toContain("task distribution: /task-tree run <task> --route elastic");
  });

  /** The live row: `The swarm shop is working · 0 of 2 done` or, with one, `Web scout is working`. */
  const TEAM_WORKS = /\b(?:is|are) working\b/u;

  it("renders the live society BOARD during a society turn, then settles ONE final answer", async () => {
    // A queued scheduler so we can pause BEFORE the final event and observe the live board.
    const queue: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { queue.push(fn); } });
    const { lastFrame, rerender } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    controller.setSocietyMode?.(true);
    controller.submit("research the market");
    // While a team works one row says how many work. Drain events until it does (mid-turn), then stop with
    // events still queued.
    let mid = "";
    while (queue.length > 1) {
      queue.shift()!();
      rerender(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
      mid = lastFrame() ?? "";
      if (TEAM_WORKS.test(mid)) break;
    }
    expect(mid).toMatch(TEAM_WORKS); // the team is one of the running rows
    expect(mid).toMatch(/◆ .* · Esc/u);
    // Now run the remaining events → the single answer settles and the (turn-scoped) tree clears.
    while (queue.length > 0) { queue.shift()!(); }
    await tick();
    rerender(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    const end = lastFrame() ?? "";
    expect(end).toContain("X market brief"); // the one final answer in the transcript
  });

  it("suppresses the redundant standalone working spinner while the live society panel is up (R20)", async () => {
    // The society panel's own header shows "N working" + per-agent timers, so a second WorkingIndicator below it
    // (its tell-tale "esc to interrupt") echoes "working" a 4th time at the bottom. It must be suppressed while the
    // panel is up, but still shown on a NORMAL busy turn.
    const mk = (withTree: boolean): ChatTuiController => ({
      start(h: TuiEventHandlers) {
        h.onStatus({ ...STATUS, busy: true, statusLabel: "society: working" });
        if (withTree) {
          h.onSocietyTree?.(foldSocietyTree([
            { kind: "plan", nodeId: "root", title: "research the market" },
            { kind: "agent.start", nodeId: "root", agentId: "a", label: "web-scout", task: "scan" },
          ] as never));
        }
      },
      submit() {}, interrupt() {}, resolveApproval() {}, stop() {}
    } as unknown as ChatTuiController);
    const withSoc = render(<ChatApp controller={mk(true)} initialStatus={{ ...STATUS, busy: true }} columns={100} />);
    await vi.waitFor(() => expect(withSoc.lastFrame() ?? "").toMatch(TEAM_WORKS)); // the team is one of the running rows
    expect(withSoc.lastFrame()).not.toMatch(/esc to interrupt|Thinking/u); // standalone spinner suppressed
    const noSoc = render(<ChatApp controller={mk(false)} initialStatus={{ ...STATUS, busy: true }} columns={100} />);
    await vi.waitFor(() => expect(noSoc.lastFrame() ?? "").toMatch(/◆ +Waiting for .*Esc stops/u)); // ...but a normal busy turn still shows it
  });
});

describe("ChatApp — address control (Phase G: /talk, 1-in/1-out)", () => {
  // Single submit only (chained keystroke submits flake under load; `/talk all` clear-parsing is covered
  // deterministically in slash.test.ts, and the controller clear in live-controller via setAddressee).
  it("/talk <role> sets the addressee pill + enables society routing", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?")); // Ink ready
    await submitSlashLine(stdin, lastFrame, "/talk researcher");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/talking to researcher/i));
    expect(controller.addressee?.()).toBe("researcher"); // routed to the controller
    expect(controller.societyMode?.()).toBe(true);         // addressing implies society routing
  });

  it("/talk <role> <question> addresses the role AND sends the question", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const submitted: string[] = [];
    const submit = controller.submit.bind(controller);
    controller.submit = (text: string) => { submitted.push(text); submit(text); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/talk researcher what is a bloom filter");
    await vi.waitFor(() => expect(submitted).toEqual(["what is a bloom filter"]));
    expect(controller.addressee?.()).toBe("researcher");
  });

  it("/talk <role> <pasted text> sends the whole paste, and echoes the short token", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const submitted: string[] = [];
    const submit = controller.submit.bind(controller);
    controller.submit = (text: string) => { submitted.push(text); submit(text); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("/talk researcher ");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/talk researcher"));
    await settleInkInput();
    const paste = Array.from({ length: 9 }, (_, i) => `log line ${i} PASTE_MARKER_${i}`).join("\n");
    stdin.write(paste);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toContain("[9 pasted lines]"));
    await settleInkInput();
    await new Promise((resolve) => setTimeout(resolve, 60));
    if (/· esc(?: dismiss)?\s*$/mu.test(lastFrame() ?? "")) stdin.write(String.fromCharCode(27));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/run command|run typed/i));
    await settleInkInput();
    await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual([paste]));
    expect(controller.addressee?.()).toBe("researcher");
    const frame = lastFrame() ?? "";
    expect(frame).toContain("9 pasted lines"); // the sent message shows the short token, not the paste
    expect(frame).not.toContain("PASTE_MARKER_7");
  });

  it("/talk <unknown> <question> sends nothing and addresses no one", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const submitted: string[] = [];
    const submit = controller.submit.bind(controller);
    controller.submit = (text: string) => { submitted.push(text); submit(text); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/talk what is a bloom filter");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/isn't a team role, so nothing was sent/));
    expect(submitted).toEqual([]);
    expect(controller.addressee?.()).toBeUndefined();
  });

  // NOTE: the REAL 1-in/1-out-under-addressing invariant is proven at the controller level
  // (live-controller.test.ts "Phase G: an ADDRESSED turn routes the address…" — the mock here ignores the
  // addressee, so this only proves the App settles a society turn into ONE message, which is still worth holding.)
  it("a society turn settles EXACTLY ONE answer in the transcript (single-output rendering)", async () => {
    // queued scheduler so we can drain the scripted society turn deterministically
    const queue: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { queue.push(fn); } });
    const { lastFrame, rerender } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await pause(20);
    controller.setSocietyMode?.(true);
    // submit one task through the controller's scripted society demo (live tree → ONE settled final answer)
    controller.submit("research the market");
    while (queue.length > 0) { queue.shift()!(); }
    await pause();
    rerender(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    const frame = lastFrame() ?? "";
    // the single final answer appears EXACTLY once — the society turn did not multiplex into multiple outputs
    expect((frame.match(/X market brief/g) ?? []).length).toBe(1);
  });
});

describe("ChatApp — Escape (Phase R)", () => {
  const ESC = String.fromCharCode(27);

  it("/stop interrupts an active turn from the composer", async () => {
    const queue: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { queue.push(fn); } });
    const interruptSpy = vi.fn();
    const orig = controller.interrupt.bind(controller);
    controller.interrupt = () => { interruptSpy(); orig(); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    controller.submit("do a long thing");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/◆ +Waiting for .*Esc stops/u));
    await submitSlashLine(stdin, lastFrame, "/stop");
    await vi.waitFor(() => expect(interruptSpy).toHaveBeenCalled());
  });

  it("/correct submits the stripped convention text as a model turn", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const submitSpy = vi.fn();
    controller.submit = submitSpy;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await submitSlashLine(stdin, lastFrame, "/correct always use ISO dates");
    await vi.waitFor(() => expect(submitSpy).toHaveBeenCalledWith("always use ISO dates"));
    expect(lastFrame() ?? "").toContain("/correct always use ISO dates");
  });

  it("idle Ctrl-C does NOT exit on a single press — it hints, and only the second press exits", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const stopSpy = vi.fn();
    const origStop = controller.stop.bind(controller);
    controller.stop = () => { stopSpy(); origStop(); };
    const interruptSpy = vi.fn();
    const origInterrupt = controller.interrupt.bind(controller);
    controller.interrupt = () => { interruptSpy(); origInterrupt(); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    // First press: NO exit — the on-screen hint says a second press is what exits.
    stdin.write("\x03");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ctrl+C again leaves"));
    expect(stopSpy).not.toHaveBeenCalled();
    expect(interruptSpy).not.toHaveBeenCalled();
    // Second press inside the window: exits, still without interrupting anything.
    stdin.write("\x03");
    await vi.waitFor(() => expect(stopSpy).toHaveBeenCalled());
    expect(interruptSpy).not.toHaveBeenCalled();
  });

  it("two idle Ctrl-C presses OUTSIDE the window do not exit (each re-arms the hint)", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const stopSpy = vi.fn();
    const origStop = controller.stop.bind(controller);
    controller.stop = () => { stopSpy(); origStop(); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    const nowSpy = vi.spyOn(Date, "now");
    try {
      nowSpy.mockReturnValue(1_000_000);
      stdin.write("\x03"); // arms at t0
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ctrl+C again leaves"));
      nowSpy.mockReturnValue(1_000_000 + IDLE_CTRL_C_EXIT_WINDOW_MS + 100);
      stdin.write("\x03"); // too late — re-arms instead of exiting
      await tick();
      expect(stopSpy).not.toHaveBeenCalled();
      // ...and a THIRD press right after the re-arm DOES exit (the window restarted).
      nowSpy.mockReturnValue(1_000_000 + IDLE_CTRL_C_EXIT_WINDOW_MS + 200);
      stdin.write("\x03");
      await vi.waitFor(() => expect(stopSpy).toHaveBeenCalled());
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("busy Ctrl-C interrupts the turn and does not exit", async () => {
    const queue: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { queue.push(fn); } });
    const stopSpy = vi.fn();
    const origStop = controller.stop.bind(controller);
    controller.stop = () => { stopSpy(); origStop(); };
    const interruptSpy = vi.fn();
    const origInterrupt = controller.interrupt.bind(controller);
    controller.interrupt = () => { interruptSpy(); origInterrupt(); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    controller.submit("do a long thing");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/◆ +Waiting for .*Esc stops/u));
    stdin.write("\x03");
    await vi.waitFor(() => expect(interruptSpy).toHaveBeenCalled());
    expect(stopSpy).not.toHaveBeenCalled();
  });

  it("a turn that Ctrl-C cannot stop is not a trap: a second press while still busy exits", async () => {
    // Measured hazard: while busy, Ctrl-C only called interrupt(); the double-press exit existed only
    // when idle. A stuck-busy state (a hung slash, a settle tail) left /exit as the only way out.
    let handlers: TuiEventHandlers | undefined;
    const stop = vi.fn();
    const interrupt = vi.fn(); // stuck: never reports busy:false
    const controller: ChatTuiController = {
      start(h) { handlers = h; h.onStatus({ statusLabel: "ready", busy: false }); },
      stop,
      submit() {},
      interrupt,
      resolveApproval() {},
    };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    handlers!.onStatus({ busy: true, statusLabel: "running /delegate" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Running \/delegate/u));
    stdin.write("\x03");
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(1));
    expect(stop).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ctrl+C again leaves"));
    stdin.write("\x03");
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
  });

  it("Ctrl-C aborts a hung fallback bridge, settles busy, and drops its late result", async () => {
    let resolveBridge!: (output: string) => void;
    let signal: AbortSignal | undefined;
    const controller = createBackendSlashProbeController();
    const dispatchBackend = vi.fn((_command: string, nextSignal?: AbortSignal) => {
      signal = nextSignal;
      return new Promise<string>((resolve) => { resolveBridge = resolve; });
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={110} dispatchBackend={dispatchBackend} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/status");
    await vi.waitFor(() => expect(dispatchBackend).toHaveBeenCalledWith("/status", expect.any(AbortSignal)));
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Running \/status/u));
    stdin.write("\x03");
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/Running \/status/u));
    resolveBridge("late bridge output");
    await tick();
    expect(lastFrame() ?? "").not.toContain("late bridge output");
  });

  it("deferred Esc aborts a hung fallback bridge and drops its late result", async () => {
    let resolveBridge!: (output: string) => void;
    let signal: AbortSignal | undefined;
    const controller = createBackendSlashProbeController();
    const dispatchBackend = vi.fn((_command: string, nextSignal?: AbortSignal) => {
      signal = nextSignal;
      return new Promise<string>((resolve) => { resolveBridge = resolve; });
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={110} dispatchBackend={dispatchBackend} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/status");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Running \/status/u));
    stdin.write(ESC);
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/Running \/status/u));
    resolveBridge("late Esc bridge output");
    await tick();
    expect(lastFrame() ?? "").not.toContain("late Esc bridge output");
  });

  it("a quick double Ctrl-C on a turn that DID stop does not exit", async () => {
    let handlers: TuiEventHandlers | undefined;
    const stop = vi.fn();
    const controller: ChatTuiController = {
      start(h) { handlers = h; h.onStatus({ statusLabel: "ready", busy: false }); },
      stop,
      submit() {},
      interrupt() { handlers?.onStatus({ busy: false, statusLabel: "interrupted" }); },
      resolveApproval() {},
    };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    handlers!.onStatus({ busy: true, statusLabel: "thinking" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/◆ +Waiting for .*Esc stops/u));
    stdin.write("\x03\x03"); // both presses in one chunk: the second reads the pre-rerender closure
    await pause(400);
    expect(stop).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").not.toContain("still stopping");
  });

  it("Esc interrupts an active turn (parity with Ctrl-C)", async () => {
    // Queued scheduler → the turn stays mid-flight (busy:true) so Esc hits the interrupt branch.
    const queue: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { queue.push(fn); } });
    const interruptSpy = vi.fn();
    const orig = controller.interrupt.bind(controller);
    controller.interrupt = () => { interruptSpy(); orig(); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    controller.submit("do a long thing"); // onStatus({busy:true}) fires synchronously; the rest is queued
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/◆ +Waiting for .*Esc stops/u));
    stdin.write(ESC);
    await vi.waitFor(() => expect(interruptSpy).toHaveBeenCalled());
  });

  it("the second Esc clears the composer draft when idle", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("draft xyzzy");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("draft xyzzy"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Esc again clears it"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("draft xyzzy"));
    expect(lastFrame() ?? "").toContain("What should we do?"); // placeholder back → composer empty
  });

  it("double-Esc rewinds the previous message into the composer for editing", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("alpha beta gamma");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("alpha beta gamma"));
    stdin.write("\r"); // submit → user echo into transcript, composer clears, history records it
    await vi.waitFor(() => expect((lastFrame() ?? "").match(/alpha beta gamma/g) ?? []).toHaveLength(1));
    // Rewind must not depend on React committing the history render between submit and the keys.
    stdin.write(ESC); // primes the rewind
    await tick(); // keep the two terminal key events distinct instead of one coalesced escape sequence
    stdin.write(ESC); // double-Esc → reloads the last message into the composer
    // now it appears TWICE: once in the transcript, once back in the composer
    await vi.waitFor(() => expect((lastFrame() ?? "").match(/alpha beta gamma/g) ?? []).toHaveLength(2));
  });
});

describe("ChatApp — permission mode cycling (Phase W / Y)", () => {
  it("Shift+Tab cycles the permission mode and confirms it in the transcript", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("[Z"); // Shift+Tab
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Omega now (?:asks first|edits without asking|only plans)\./));
    expect(controller.permissionMode?.()).toBe("auto-edit"); // default → auto-edit (first cycle step)
  });

  it("/login opens the accounts, and behind the first row the ways to connect a model", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/login");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Accounts[^]*❯ Add an account or a key/u)); // one is connected
    await new Promise((resolve) => setTimeout(resolve, 650)); // right behind the Enter that opened it, the next one takes nothing
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Connect a model"));
    expect(lastFrame() ?? "").toContain("❯ ChatGPT");
  });

  it("/login → 'API key' opens the field that shows no key", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/login");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Accounts[^]*❯ Add an account or a key/u)); // one is connected
    await new Promise((resolve) => setTimeout(resolve, 650)); // right behind the Enter that opened it, the next one takes nothing
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Connect a model"));
    stdin.write("4");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter saves · Esc back"));
    expect(lastFrame() ?? "").toContain("It stays hidden");
  });

  it("/mode <name> sets the posture via the controller", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/mode plan");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega now only plans."));
    expect(controller.permissionMode?.()).toBe("plan");
  });

  it("/mode yolo does not grant full-access — /yolo is a receipt, not a weaken alias", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/mode yolo");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/yolo does not turn off approvals"));
    expect(controller.permissionMode?.()).toBe("default");
    expect(lastFrame() ?? "").not.toMatch(/FULL ACCESS|rarely asks/i);
  });

  it("/permission-mode yolo is refused the same way — the backend alias is not a way around /mode", async () => {
    // Sweep flow f0024: `/permission-mode` reached the backend `/mode` alias, whose normalizer maps
    // yolo|bypass|all to full-access, and printed "mode → FULL ACCESS" (a later `git clean -nf` ran
    // with no card). It must reach the native /mode handler and its refusal instead.
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const dispatched: string[] = [];
    const dispatchSlash = controller.dispatchSlash?.bind(controller);
    controller.dispatchSlash = (line: string) => { dispatched.push(line); dispatchSlash?.(line); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/permission-mode yolo");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/yolo does not turn off approvals"));
    expect(controller.permissionMode?.()).toBe("default");
    expect(dispatched.filter((line) => /permission-mode/i.test(line))).toEqual([]);
    // The named mode still works through the alias.
    await submitSlashLine(stdin, lastFrame, "/permission-mode plan");
    await vi.waitFor(() => expect(controller.permissionMode?.()).toBe("plan"));
  });
});

describe("ChatApp — queued tasks while busy (parity with Claude/Codex)", () => {
  it("a task submitted while a turn is in-flight is QUEUED (shown, not run concurrently)", async () => {
    const queue: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { queue.push(fn); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    // First task → the mock controller flips busy:true synchronously (reply is queued in the scheduler).
    stdin.write("first task");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first task"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    // Second task WHILE busy → queued (a visible "queued" notice), not a concurrent turn.
    stdin.write("second task");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second task"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/goes out next {3}second task/u));
  });
});

// W2-02 — a controller that exposes the real steering surface (steer/steerMember/takePendingSteers)
// so the App routes Enter-while-busy → queue, Ctrl+S → steer, Esc → flush-to-composer. The
// register/idle logic mirrors the live controller (register only while a MODEL turn is in flight).
function createSteeringController(turnQueue: TuiTurnQueue): {
  readonly controller: ChatTuiController & { readonly turnQueue: TuiTurnQueue };
  readonly submitted: string[];
  readonly pendingSteers: () => readonly string[];
} {
  let h: TuiEventHandlers | undefined;
  let busy = false;
  const submitted: string[] = [];
  const registry = createSteerRegistry();
  const reg = (target: SteerTarget, text: string, display?: string): TuiSteerAck => {
    const body = text.trim();
    if (body.length === 0 || !busy) { return { registered: false, receipt: formatSteerIdleNotice() }; }
    registry.register({ ownerId: 1, text: body, ...(display !== undefined ? { display } : {}), target, nowMs: 0 });
    return { registered: true, receipt: formatSteerRegisteredReceipt(target) };
  };
  const controller = {
    turnQueue,
    start(handlers: TuiEventHandlers) { h = handlers; handlers.onStatus({ statusLabel: "ready", busy: false }); },
    submit(text: string) { submitted.push(text); busy = true; h?.onStatus({ busy: true, statusLabel: "agent working" }); },
    interrupt() { busy = false; h?.onStatus({ busy: false, statusLabel: "interrupted" }); },
    resolveApproval() {},
    stop() {},
    steer: (text: string, display?: string) => reg({ kind: "turn" }, text, display),
    steerMember: (role: string, text: string, display?: string) => reg({ kind: "society", role }, text, display),
    takePendingSteers: () => registry.flush().map((s) => s.text),
  };
  return {
    controller: controller as unknown as ChatTuiController & { readonly turnQueue: TuiTurnQueue },
    submitted,
    pendingSteers: () => registry.pending().map((s) => s.text),
  };
}

describe("ChatApp — queue by default, explicit steer now, Esc flushes", () => {
  it("Enter-while-busy QUEUES and keeps the message pinned above the composer", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, submitted } = createSteeringController(turnQueue);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("first job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    // A normal message typed while busy is a follow-up, never an implicit course correction.
    stdin.write("use the v2 API");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("use the v2 API"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/goes out next {3}use the v2 API/u));
    expect(turnQueue.size()).toBe(1);
    expect(submitted).toEqual(["first job"]);
  });

  it("`/steer <text>` while busy steers the active turn", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, submitted } = createSteeringController(turnQueue);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("first job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    stdin.write("/steer use the staging config");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/steer use the staging config"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega reads this after the step that runs now"));
    expect(submitted).toEqual(["first job"]);
    expect(turnQueue.size()).toBe(0);
  });

  it("Ctrl+S while busy STEERS the draft immediately", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, pendingSteers } = createSteeringController(turnQueue);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("first job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    stdin.write("use the v2 API");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("use the v2 API"));
    stdin.write("\u0013");
    await vi.waitFor(() => expect(pendingSteers()).toEqual(["use the v2 API"]));
    expect(turnQueue.size()).toBe(0);
  });

  it("Ctrl+S with an empty draft promotes the newest pinned queue item to steer-now", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller, pendingSteers } = createSteeringController(turnQueue);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("first job\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    stdin.write("queued correction\r");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));
    stdin.write("\u0013");
    await vi.waitFor(() => expect(pendingSteers()).toEqual(["queued correction"]));
    expect(turnQueue.size()).toBe(0);
  });

  it("Esc-while-busy FLUSHES the queued items + pending steers back into the composer", async () => {
    const turnQueue = createTuiTurnQueue();
    const { controller } = createSteeringController(turnQueue);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("first job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    // Explicitly steer one thing and queue another normally.
    stdin.write("/steer steer alpha");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/steer steer alpha"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega reads this"));
    stdin.write("queue beta");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("queue beta"));
    stdin.write("\r");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));
    // Esc → interrupt + flush: the held work becomes editable composer text; the queue empties.
    stdin.write("\u001B"); // Esc
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/Esc stops|esc to interrupt/iu));
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("queue beta");
      expect(frame).toContain("steer alpha");
    });
    expect(turnQueue.size()).toBe(0);
  });
});

describe("ChatApp — a start of somebody who has used Omega before", () => {
  it("has its header, with the safety line right under it, and no tip", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-returning-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(path.join(home, "chat-input-history.jsonl"), `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", text: "hello" })}\n`);
    let handlers: TuiEventHandlers | undefined;
    const base = createMockTuiController({ schedule: () => {} });
    const controller = { ...base, start(h: TuiEventHandlers) { handlers = h; base.start(h); } };
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={home} env={{ OMEGA_HOME: home, HOME: home }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    // The header waits above the message box for the safety line, which is printed right under it.
    expect((lastFrame() ?? "").split("\n").slice(0, 2).map((row) => row.trim())).toEqual([expect.stringMatching(/^Omega in omega-returning-\S+, main$/u), ""]);
    expect(lastFrame() ?? "").not.toMatch(/Try: |tip ·|tip: /u);
    handlers!.onMessage({ id: "start-safety-1", role: "system", text: "Omega asks before it changes anything here." });
    handlers!.onMessage({ id: "sys-2", role: "system", text: "second row" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second row"));
    expect(lastFrame() ?? "").toMatch(/^ *Omega in omega-returning-\S+, main\n *Omega asks before it changes anything here\.\n\n/u);
    expect((lastFrame() ?? "").match(/Omega (?:in|asks) /gu)).toHaveLength(2);
  });
});

describe("ChatApp mounts with an injected backend bridge", () => {
  it("renders with the dispatchBackend prop supplied", () => {
    const controller = createMockTuiController({ schedule: () => {} });
    const dispatchBackend = (cmd: string): Promise<string> => Promise.resolve(`REAL OUTPUT for ${cmd}`);
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} dispatchBackend={dispatchBackend} />
    );
    expect(lastFrame() ?? "").toMatch(/^ *Omega in \S/u);
  });

  it("routes backend slash commands through the live controller and renders the transcript output", async () => {
    const controller = createBackendSlashProbeController({
      onDispatchSlash(line, handlers) {
        handlers.onStatus({ busy: true, statusLabel: `running ${line.split(/\s+/)[0]}` });
        handlers.onMessage({ id: "cmd-status", role: "system", text: `live slash output for ${line}` });
        handlers.onStatus({ busy: false, statusLabel: "ready" });
      }
    });
    const dispatchBackend = vi.fn(async (cmd: string) => `fallback output for ${cmd}`);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={110} dispatchBackend={dispatchBackend} />
    );

    await submitSlashLine(stdin, lastFrame, "/status");

    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("/status");
      expect(frame).toContain("live slash output for /status");
    });
    expect(controller.dispatched).toEqual(["/status"]);
    expect(controller.submitted).not.toHaveBeenCalled();
    expect(dispatchBackend).not.toHaveBeenCalled();
  });

  it("falls back to the injected backend bridge and renders command output when the controller has no live slash dispatcher", async () => {
    const controller = createBackendSlashProbeController();
    const dispatchBackend = vi.fn(async (cmd: string) => `fallback slash output for ${cmd}`);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={110} dispatchBackend={dispatchBackend} />
    );

    await submitSlashLine(stdin, lastFrame, "/status");

    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("/status");
      expect(frame).toContain("fallback slash output for /status");
      expect(frame).toContain("Opus 4.8"); // calm status line: essential-only model label (no idle "ready")
    });
    expect(dispatchBackend).toHaveBeenCalledWith("/status", expect.any(AbortSignal));
    expect(controller.submitted).not.toHaveBeenCalled();
  });

  it("redacts an ambiguous fallback bridge failure before it reaches the transcript", async () => {
    const secret = "sk-ant-app-bridge-secret-424242";
    const controller = createBackendSlashProbeController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={110}
        dispatchBackend={async () => { throw new Error(`Bearer ${secret} /Users/alice/.omega/connect.json`); }}
      />
    );
    await submitSlashLine(stdin, lastFrame, "/status");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("The backend command couldn't complete."));
    expect(lastFrame() ?? "").not.toContain(secret);
    expect(lastFrame() ?? "").not.toContain("/Users/alice/.omega/connect.json");
  });
});

describe("ChatApp — /mcp add (Phase MCP: the REAL wired path App→parser→controller)", () => {
  it("`/mcp add` parses + calls controller.addMcpServer and shows the honest receipt", async () => {
    const calls: Array<{ name: string; command?: string; trusted?: boolean }> = [];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      addMcpServer: (entry: { name: string; command?: string; trusted?: boolean }) => {
        calls.push(entry);
        return { ok: true, note: `added "${entry.name}" (gated); tools load on next start` };
      }
    };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/mcp add demo npx -y pkg");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/added .*demo.*gated/i));
    expect(lastFrame() ?? "").toMatch(/next start/i);
    // the glue actually reached the controller with the parsed entry
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: "demo", command: "npx" });
  });

  it("a malformed `/mcp add` surfaces the parser error and never calls the controller", async () => {
    let called = false;
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = { ...base, addMcpServer: () => { called = true; return { ok: true }; } };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/mcp add lonely"); // a stdio server with no command
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/command|required|usage/i));
    expect(called).toBe(false);
  });
});

describe("ChatApp — /schedule (Phase V: the wired path App→parser→controller)", () => {
  it("`/schedule in 5m <prompt>` parses + creates via the controller and confirms with an id", async () => {
    const created: Array<{ prompt: string }> = [];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      scheduleTask: (spec: { prompt: string; trigger: unknown }) => {
        created.push(spec);
        return Promise.resolve({ id: "sch_test1", prompt: spec.prompt, trigger: spec.trigger, status: "pending", createdAt: 0, fireCount: 0 });
      }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/schedule in 5m water the plants");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/scheduled sch_test1/i));
    expect(created).toHaveLength(1);
    expect(created[0]!.prompt).toBe("water the plants");
  });

  it("a monitor the sandbox refuses is reported as not scheduled — never a \"scheduled\" line", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      scheduleTask: () => Promise.reject(new Error("not scheduled: Sandbox command is denied by policy: rm"))
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/schedule when rm -rf build then tell me");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/not scheduled: Sandbox command is denied by policy: rm/));
    expect(lastFrame() ?? "").not.toMatch(/⏰ scheduled/);
  });

  it("`/schedule list` and `/manage` on a schedule file that cannot be read do not end the chat; the first says why", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listScheduledTasks: () => { throw new Error("the scheduled tasks can not be read: EACCES: permission denied"); }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/schedule list");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("the scheduled tasks can not be read: EACCES"));
    expect(lastFrame() ?? "").not.toContain("no scheduled tasks.");
    await submitSlashLine(stdin, lastFrame, "/manage");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Planned for later"));
  });

  it("a malformed `/schedule` surfaces the parser error and never creates a task", async () => {
    let created = 0;
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = { ...base, scheduleTask: () => { created += 1; return Promise.resolve({ id: "x", prompt: "", trigger: { kind: "once", at: 0 }, status: "pending" as const, createdAt: 0, fireCount: 0 }); } } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/schedule in 5q nope"); // bad duration
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/bad duration|usage/i));
    expect(created).toBe(0);
  });
});

describe("ChatApp — process panel per-row cancel (Phase V.4)", () => {
  it("shows the main process CPU, RSS and disk line when rows come from the async process list", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller: typeof base = {
      ...base,
      listProcessesAsync: async () => [
        { id: "sh-1", kind: "shell" as const, label: "sleep 30", status: "running" as const }
      ]
    };
    // Only the async list: the panel must sample host resources on that path too.
    delete (controller as { listProcesses?: unknown }).listProcesses;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/ps");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("sleep 30"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/main · CPU .* · RSS \d/u));
  });

  it("redacts scheduled and background process rows supplied by a controller", async () => {
    const secret = "sk-ant-process-secret-424242";
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => [
        { id: "sch-secret", kind: "scheduled" as const, label: `scheduled ${secret}`, detail: "/Users/alice/.omega/connect.json", status: "running" as const },
        { id: "bg-secret", kind: "background-task" as const, label: `background Bearer ${secret}`, status: "failed" as const }
      ]
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("scheduled"));
    expect(lastFrame() ?? "").not.toContain(secret);
    expect(lastFrame() ?? "").toContain("/Users/alice/.omega/connect.json");
  });

  it("Stop it on a selected scheduled row cancels that scheduled task (not the active turn)", async () => {
    const cancelled: string[] = [];
    let interrupted = 0;
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => [
        { id: "sch_9", kind: "scheduled" as const, label: "nightly", status: "running" as const }
      ],
      cancelScheduledTask: (id: string) => { cancelled.push(id); return true; },
      interrupt: () => { interrupted += 1; }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("nightly")); // the panel (with the row) is mounted
    await stopMarked(stdin, lastFrame); // the selected (scheduled) row
    await vi.waitFor(() => expect(cancelled).toEqual(["sch_9"]));
    expect(interrupted).toBe(0); // did NOT interrupt the active turn
  });

  it("Stop it on a scheduled row says why when the schedule file cannot be read, and the chat goes on", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => [{ id: "sch_9", kind: "scheduled" as const, label: "nightly", status: "running" as const }],
      cancelScheduledTask: () => { throw new Error("the scheduled tasks can not be read: EACCES: permission denied"); }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("nightly"));
    await stopMarked(stdin, lastFrame);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("the scheduled tasks can not be read: EACCES"));
    expect(lastFrame() ?? "").not.toContain("cancelled scheduled");
  });

  it("the text at the end of the chat names a running background task and says how to go on with it", async () => {
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => [{ id: "bg-1", kind: "background-task" as const, label: "build the report", status: "running" as const }]
    } as typeof base;
    const { lastFrame } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    const text = readTuiExitEpilogue(controller);
    expect(text).toContain("Stopped with this chat: the task “build the report”.");
    expect(text).toContain("What the task did so far is kept: open the chat again, and /tasks shows how to go on with it.");
  });

  it("Stop it on a selected background-task row cancels THAT task, not the active turn (R23)", async () => {
    const killed: string[] = [];
    let interrupted = 0;
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => [
        { id: "bg_3", kind: "background-task" as const, label: "build the report", status: "running" as const }
      ],
      cancelBackgroundTask: (id: string) => { killed.push(id); },
      interrupt: () => { interrupted += 1; }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    // The background tray names a running row too, so wait for the panel's own header before pressing Enter.
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Running work[\s\S]*build the report/));
    await stopMarked(stdin, lastFrame);
    await vi.waitFor(() => expect(killed).toEqual(["bg_3"]));
    expect(interrupted).toBe(0); // the specific task was killed, NOT the active turn
  });

  it("Stop it on a selected SHELL row kills THAT process via killProcess and prints its receipt (W2-05)", async () => {
    const killed: string[] = [];
    let interrupted = 0;
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => [
        { id: "pid-4242", kind: "shell" as const, label: "bash -lc pnpm test", status: "running" as const }
      ],
      killProcess: async (id: string) => {
        killed.push(id);
        return { ok: true, note: "✓ killed 4242 — bash -lc pnpm test" };
      },
      interrupt: () => { interrupted += 1; }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    // The background tray names a running shell too, so wait for the panel's own header before pressing Enter.
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Running work[\s\S]*pnpm test/));
    await stopMarked(stdin, lastFrame);
    await vi.waitFor(() => expect(killed).toEqual(["pid-4242"]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ killed 4242"));
    expect(interrupted).toBe(0); // the specific process died, NOT the active turn
  });

  it("the open panel follows the live list — it is not a snapshot taken when it opened (f0000)", async () => {
    // Pre-fix the rows were read once at /ps: a shell that started (or finished) while the panel was
    // open never showed, and the panel came back stale after a preempting approval card.
    let rows: RunningProcess[] = [];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = { ...base, listProcesses: () => rows } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Nothing runs right now."));
    rows = [{ id: "qs-1", kind: "shell", label: "sleep 6", status: "running", detail: "! shell" }];
    await vi.waitFor(() => {
      expect(lastFrame() ?? "").toMatch(/Running work\s+1 active · 1 total/u);
      expect(lastFrame() ?? "").toContain("sleep 6");
    }, { timeout: 4_000 });
    rows = [];
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Running work\s+0 active · 0 total/u), { timeout: 4_000 });
  });

  // The selected row's line in the panel (`❯ <glyph> [kind]` marks it).
  const selectedRowLine = (frame: string): string | undefined =>
    frame.replace(/\x1b\[[0-9;]*m/gu, "").split("\n").find((line) => /❯ \S+ \[(?:task |agent|shell|sched|mcp  )\]/u.test(line));

  it("'k' after the SELECTED row finished on its own stops nothing — it never slides onto another row (f0000 live refresh)", async () => {
    // The panel re-reads the live list every second. With an INDEX selection, the selected `! sleep 6`
    // finishing left index 1 → clamped onto the background lane, and `k` cancelled a lane the user never picked.
    const cancelledBg: string[] = [];
    const killed: string[] = [];
    let interrupted = 0;
    let rows: RunningProcess[] = [
      { id: "bg-1", kind: "background-task", label: "coder lane", status: "running" },
      { id: "qs-1", kind: "shell", label: "sleep 6", status: "running", detail: "! shell" }
    ];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => rows,
      cancelBackgroundTask: (id: string) => { cancelledBg.push(id); },
      killProcess: async (id: string) => { killed.push(id); return { ok: true, note: `stopped ${id}` }; },
      interrupt: () => { interrupted += 1; }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    await vi.waitFor(() => expect(selectedRowLine(lastFrame() ?? "")).toContain("coder lane"));
    stdin.write("\u001B[B"); // Down → the user picks `sleep 6`
    await vi.waitFor(() => expect(selectedRowLine(lastFrame() ?? "")).toContain("sleep 6"));
    rows = [rows[0]!]; // `sleep 6` finishes on its own; the next refresh drops its row
    // The bottom row can still name it for a moment.
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/\] sleep 6/u), { timeout: 4_000 });
    stdin.write("\r"); // no row is marked, so there is nothing to choose
    // Wait for EITHER outcome, then pin the right one — a bare "never called" would pass vacuously.
    await vi.waitFor(() => expect(cancelledBg.length > 0 || (lastFrame() ?? "").includes("nothing was stopped")).toBe(true));
    expect(cancelledBg).toEqual([]);
    expect(lastFrame() ?? "").toContain("no longer listed");
    expect(killed).toEqual([]);
    expect(interrupted).toBe(0);
    expect(selectedRowLine(lastFrame() ?? "")).toBeUndefined(); // no row is highlighted in its place
  }, 15_000); // two refresh-dependent waits on a loaded host

  it("a row that APPEARS while the panel is open is not auto-picked: Enter needs ↑/↓ first (f0000 live refresh)", async () => {
    const cancelledBg: string[] = [];
    let rows: RunningProcess[] = [];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => rows,
      cancelBackgroundTask: (id: string) => { cancelledBg.push(id); }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Nothing runs right now."));
    rows = [{ id: "bg-1", kind: "background-task", label: "coder lane", status: "running" }];
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("coder lane"), { timeout: 4_000 });
    expect(selectedRowLine(lastFrame() ?? "")).toBeUndefined();
    stdin.write("\r"); // no row is marked, so there is nothing to choose
    await vi.waitFor(() => expect(cancelledBg.length > 0 || (lastFrame() ?? "").includes("no row selected")).toBe(true));
    expect(cancelledBg).toEqual([]);
    stdin.write("\u001B[B"); // the user picks it
    await vi.waitFor(() => expect(selectedRowLine(lastFrame() ?? "")).toContain("coder lane"));
    await stopMarked(stdin, lastFrame);
    await vi.waitFor(() => expect(cancelledBg).toEqual(["bg-1"]));
  }, 15_000); // two refresh-dependent waits on a loaded host

  it("a re-sort under the selection keeps `k` on the row the user picked (f0000 live refresh)", async () => {
    // Nothing is removed: the running background task turns done and sorts below the selected scheduled
    // row. An index selection now pointed at the background task.
    const cancelledBg: string[] = [];
    const cancelledSched: string[] = [];
    let rows: RunningProcess[] = [
      { id: "bg-1", kind: "background-task", label: "coder lane", status: "running" },
      { id: "sch-1", kind: "scheduled", label: "nightly digest", status: "running" }
    ];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => rows,
      cancelBackgroundTask: (id: string) => { cancelledBg.push(id); },
      cancelScheduledTask: (id: string) => { cancelledSched.push(id); return true; }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    await vi.waitFor(() => expect(selectedRowLine(lastFrame() ?? "")).toContain("coder lane"));
    stdin.write("\u001B[B"); // Down → the user picks the scheduled row
    await vi.waitFor(() => expect(selectedRowLine(lastFrame() ?? "")).toContain("nightly digest"));
    rows = [rows[1]!, { ...rows[0]!, status: "done" }];
    await vi.waitFor(() => {
      const frame = (lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/gu, "");
      expect(frame).toMatch(/Running work\s+1 active · 2 total/u);
      expect(frame.indexOf("nightly digest")).toBeLessThan(frame.indexOf("coder lane"));
    }, { timeout: 4_000 });
    expect(selectedRowLine(lastFrame() ?? "")).toContain("nightly digest"); // the cursor followed the row
    await stopMarked(stdin, lastFrame);
    await vi.waitFor(() => expect(cancelledSched).toEqual(["sch-1"]));
    expect(cancelledBg).toEqual([]);
  }, 15_000); // two refresh-dependent waits on a loaded host

  it("Stop it on a non-killable row (mcp) explains its real control and NEVER interrupts the turn (W2-05)", async () => {
    let interrupted = 0;
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = {
      ...base,
      listProcesses: () => [
        { id: "mcp:notion", kind: "mcp" as const, label: "notion", status: "running" as const }
      ],
      interrupt: () => { interrupted += 1; }
    } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/processes");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("notion"));
    await stopMarked(stdin, lastFrame);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/mcp disable notion"));
    expect(interrupted).toBe(0); // no fall-through to the global interrupt
  });
});

describe("ChatApp — focus view", () => {
  it.each([
    ["not in a chat that only opens so by default", { focus: true }, false, false],
    ["in one that was started with --fullscreen", { focus: true }, true, true],
    ["where /message-box was chosen too", { focus: true, messageBox: "bottom" }, false, true],
  ])("a saved focus view applies %s", async (_, saved, fullscreenByFlag, applies) => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-focus-"));
    writeFileSync(path.join(home, "tui-preferences.json"), JSON.stringify(saved));
    const { lastFrame, unmount } = render(<ChatApp controller={createMockTuiController({ schedule: () => {} })} initialStatus={STATUS} columns={100} rows={30} fullscreen fullscreenByFlag={fullscreenByFlag} workspaceRoot={home} env={{ OMEGA_HOME: home, HOME: home }} />);
    try {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      expect((lastFrame() ?? "").includes("focus · latest turn")).toBe(applies);
    } finally {
      unmount();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the scrollback transcript and points to /message-box when /focus is asked for outside it", async () => {
    let handlers: TuiEventHandlers | undefined;
    const base = createMockTuiController({ schedule: () => {} });
    const controller = { ...base, start(h: TuiEventHandlers) { handlers = h; base.start(h); } };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    handlers!.onMessage({ id: "focus-history", role: "assistant", text: "an earlier settled answer" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("an earlier settled answer"));
    await submitSlashLine(stdin, lastFrame, "/focus on");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("The focus view needs the message box at the bottom: /message-box."));
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("focus · latest turn");
    expect(frame.match(/an earlier settled answer/gu)).toHaveLength(1);
  });
});

describe("ChatApp — resize awareness (Phase RESIZE)", () => {
  const widest = (frame: string): number =>
    Math.max(0, ...frame.split("\n").map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").length));
  // ink-testing-library runs Ink in debug mode: every frame prepends the immutable Static
  // history captured at its original width. Measure the idle composer + footer this test owns,
  // while separately asserting that resize neither rewrites nor duplicates settled scrollback.
  const idleRegions = (frame: string): { scrollback: string; live: string } => {
    const lines = frame.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
    const prompt = lines.findIndex((line) => line.includes("What should we d")); // the narrowest one cuts the last letters
    expect(prompt, frame).toBeGreaterThan(0);
    expect(lines[prompt - 1]).toMatch(/^ *▄+ *$/u);
    return { scrollback: lines.slice(0, prompt - 1).join("\n"), live: lines.slice(prompt - 1).join("\n") };
  };
  /** What was said, without the margin, which a narrow window gives away. */
  const said = (text: string): string => text.replace(/^ +/gmu, "");
  const resize = (stdout: unknown, columns: number): void => {
    Object.defineProperty(stdout, "columns", { value: columns, configurable: true });
    (stdout as { emit: (event: string) => void }).emit("resize");
  };

  it("reflows the live area to a narrower width when the terminal resizes", async () => {
    const controller = createMockTuiController({ schedule: () => {} });
    // NO `columns` prop → the App tracks the (fake) stdout's live width + resize events.
    const { lastFrame, stdout } = render(<ChatApp controller={controller} initialStatus={STATUS} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    const before = idleRegions(lastFrame() ?? "");
    const wide = widest(before.live);
    expect(wide).toBe(surfaceEdge(100) + surfaceWidth(100)); // the box ends where every surface does
    expect(before.scrollback).toMatch(/^ *Omega in \S/u);

    resize(stdout, 32); // columns is getter-only on the test stdout

    await vi.waitFor(() => {
      const after = idleRegions(lastFrame() ?? "");
      expect(widest(after.live)).toBeLessThan(wide); // the live region shrank to the new width
      expect(widest(after.live)).toBe(32);
      expect(after.live).toContain("Opus 4.8");
      expect(said(after.scrollback)).toBe(said(before.scrollback));
    });
    resize(stdout, 80);
    await vi.waitFor(() => {
      const after = idleRegions(lastFrame() ?? "");
      expect(widest(after.live)).toBe(surfaceEdge(80) + surfaceWidth(80));
      expect(said(after.scrollback)).toBe(said(before.scrollback));
    });
  });

  it("an explicit columns prop (tests) wins and ignores resize events", async () => {
    const controller = createMockTuiController({ schedule: () => {} });
    const { lastFrame, stdout } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={70} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    const before = widest(idleRegions(lastFrame() ?? "").live);
    expect(before).toBe(surfaceEdge(70) + surfaceWidth(70));
    resize(stdout, 20);
    // The rows at the bottom keep the fixed width; only the box is never wider than the terminal is now.
    await vi.waitFor(() => expect(widest(idleRegions(lastFrame() ?? "").live)).toBe(before - surfacePad(70)));
  });

  it("settles a new nested tool card at the resized width without replaying old history", async () => {
    let handlers: TuiEventHandlers | undefined;
    const base = createMockTuiController({ schedule: () => {} });
    const controller = { ...base, start(h: TuiEventHandlers) { handlers = h; base.start(h); } };
    const { lastFrame, stdout } = render(<ChatApp controller={controller} initialStatus={STATUS} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    const history = said((lastFrame() ?? "").split("\n")[0]!);
    resize(stdout, 32);
    await vi.waitFor(() => expect(widest(idleRegions(lastFrame() ?? "").live)).toBe(32));
    handlers!.onMessage({ id: "resized-nested-tool", role: "tool", text: "", tool: {
      name: "elastic:find_files", state: "ok", detail: "Read the local manifest and retain the result.", output: "NARROW_OUTPUT", elapsedMs: 120
    } });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("NARROW_OUTPUT"));
    const after = idleRegions(lastFrame() ?? "");
    expect(said(after.scrollback).startsWith(history)).toBe(true);
    expect(after.scrollback.match(/^ *Omega in /gmu)).toHaveLength(1);
    const appended = after.scrollback.split("\n").slice(1).join("\n");
    expect(widest(appended)).toBeLessThanOrEqual(32);
    expect(appended).toContain("NARROW_OUTPUT");
    expect(appended).not.toMatch(/[╭╰│]/u);
    expect(widest(after.live)).toBe(32);
  });
});

describe("ChatApp — /mcp key (Phase MCP 3b: masked secret entry, never echoed)", () => {
  it("opens the masked overlay, stores the value, and NEVER prints the secret to the transcript", async () => {
    const stored: Array<{ name: string; value: string }> = [];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = { ...base, storeMcpSecret: (name: string, value: string) => { stored.push({ name, value }); } } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/mcp key NOTION_TOKEN");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Paste the value of NOTION_TOKEN"));
    stdin.write("sk-supersecret-123"); // typed into the masked field
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•")); // masked, not the raw chars
    expect(lastFrame() ?? "").not.toContain("sk-supersecret-123"); // never echoed while typing
    stdin.write("\r"); // save
    await vi.waitFor(() => expect(stored).toEqual([{ name: "NOTION_TOKEN", value: "sk-supersecret-123" }]));
    expect(lastFrame() ?? "").not.toContain("sk-supersecret-123"); // not in the confirmation either
  });
});

describe("ChatApp — /secret says where the value is", () => {
  it.each([
    ["given", "✓ stored MY_TOKEN for this chat's shell."],
    ["waiting", "✓ stored MY_TOKEN. This chat's shell has not started yet and gets MY_TOKEN when it does"],
    ["refused", "✓ stored MY_TOKEN, but the shell of this chat takes no secrets."],
  ] as const)("%s", async (shell, said) => {
    const stored: string[] = [];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller = { ...base, storeMcpSecret: (name: string) => { stored.push(name); }, addChatSecret: () => shell } as typeof base;
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={200} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/secret MY_TOKEN");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Paste the value of MY_TOKEN"));
    stdin.write("made-up-value-1234");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(said));
    expect(stored).toEqual(["MY_TOKEN"]);
    expect(lastFrame() ?? "").not.toMatch(/couldn't complete|made-up-value/u);
  });
});

describe("ChatApp — /import (Phase IMPORT: read-only preview)", () => {
  it("previews importable config (hermes/openclaw) without leaking secrets", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    // env points HOME at a dir with no .hermes/.openclaw → both report 'not found' (no crash, no secrets)
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} env={{ HOME: "/tmp/omega-no-such-home-xyz" }} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/import");
    await vi.waitFor(() => {
      const f = lastFrame() ?? "";
      expect(f).toMatch(/importable config/i);
      expect(f).toContain("hermes");
      expect(f).toContain("openclaw");
    });
  });
});

describe("ChatApp — full-screen app mode (R3)", () => {
  it("renders a fixed-height app: the first words, the transcript, and a pinned composer + status", async () => {
    const ctl = {
      start(h: import("./types.js").TuiEventHandlers) {
        h.onStatus(STATUS);
        h.onMessage({ id: "u1", role: "user", text: "build the retry wrapper" });
        h.onMessage({ id: "a1", role: "assistant", text: "On it." });
      },
      submit() {}, interrupt() {}, resolveApproval() {}, stop() {},
    } as unknown as import("./types.js").ChatTuiController;
    const el = <ChatApp controller={ctl} initialStatus={STATUS} columns={90} rows={24} fullscreen />;
    const { lastFrame, rerender } = render(el);
    await tick();
    rerender(el); // direct (non-Static) transcript needs the effect-flush before the frame settles
    const frame = (lastFrame() ?? "").replace(/\x1b\[[0-9;]*m/g, "");
    expect(frame.split("\n")).toHaveLength(24);
    expect(frame.match(/Omega in /gu)).toHaveLength(1);  // the first words are the beginning of the chat
    expect(frame).toContain("build the retry wrapper");  // the transcript in the bounded region
    expect(frame).toContain("What should we do?");              // pinned composer
    expect(frame).toContain("Opus 4.8");                // pinned calm status bar (essential-only model label)
  });

});


describe("ChatApp — I3 Ctrl-G $EDITOR round-trip", () => {
  it("hands the draft to the injected editor and loads the edited text back", async () => {
    const controller = createMockTuiController();
    const editInEditor = vi.fn((line: string) => Promise.resolve(line + " (edited)"));
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} editInEditor={editInEditor} />
    );
    stdin.write("draft body");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("draft body"));
    stdin.write("\x07"); // Ctrl-G
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("draft body (edited)"));
    // The second argument carries the notice hooks (no editor configured / editor failed to start).
    expect(editInEditor).toHaveBeenCalledWith("draft body", expect.objectContaining({ onError: expect.any(Function) }));
  });

  it("an editor that cannot start is reported, and the draft is kept (it used to just redraw)", async () => {
    const controller = createMockTuiController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={110}
        editInEditor={(line, options) => { options?.onError?.("code --wait: spawn code ENOENT"); return line; }}
      />
    );
    stdin.write("keep this");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("keep this"));
    stdin.write("\x07");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("couldn't open your editor (code --wait: spawn code ENOENT)"));
    expect(lastFrame() ?? "").toContain("keep this");
  });

  it("while a turn runs, ⌃G says when the editor will open instead of ignoring the key", async () => {
    const queue: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { queue.push(fn); } });
    const editInEditor = vi.fn((line: string) => line);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={110} editInEditor={editInEditor} />
    );
    await tick();
    controller.submit("do a long thing");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/◆ +Waiting for .*Esc stops/u));
    stdin.write("\x07");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("the editor opens once this turn finishes"));
    expect(editInEditor).not.toHaveBeenCalled();
  });
});

describe("ChatApp — I10 queue preview", () => {
  it("shows WHAT is queued while a turn is in flight, then drains it", async () => {
    // Hold the mock turn in-flight (same clock as W1-03). The default 360ms setTimeout
    // settle races under serial Ink load: the first turn finishes before Enter, so the
    // follow-up runs immediately and the queue preview never appears.
    const pending: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { pending.push(fn); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    stdin.write("first task");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first task"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS)); // busy
    stdin.write("second task");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second task"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/goes out next {3}second task/u)); // the preview row (I10)
    // When the first turn settles the queued task auto-runs and the preview empties.
    while (pending.length > 0) { pending.shift()!(); }
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/goes out next {3}second task/u), { timeout: 3000 });
  });
});

describe("ChatApp — W1-03 one queue (alt+↑ pop-to-edit, honest footer, controller queue adoption)", () => {
  /** Drive the app busy with one turn, then queue the given follow-ups (deferred mock scheduler keeps busy). */
  async function queueWhileBusy(
    stdin: { write: (s: string) => void },
    lastFrame: () => string | undefined,
    followUps: readonly string[]
  ): Promise<void> {
    stdin.write("first task");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first task"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    for (const [index, text] of followUps.entries()) {
      stdin.write(text);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(text));
      stdin.write("\r");
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(new RegExp(`${index === 0 ? "goes out next" : "then"} {3,}${text}`, "u")));
    }
  }

  it("the last row of the box says how to get a waiting message back", async () => {
    const pending: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { pending.push(fn); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await queueWhileBusy(stdin, lastFrame, ["second task"]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/goes out next {3}second task/u));
    // Only what works now: this controller takes no words in between, so Ctrl+S is not named (box-words.test.ts has the others).
    expect(messageBoxNote(lastFrame() ?? "")).toBe("Up: change it");
  });

  it("keeps the waiting messages in one row below a question of Omega, and the window is not higher for it", async () => {
    let h: TuiEventHandlers | undefined;
    const base = createMockTuiController({ schedule: () => {} });
    const controller = { ...base, start: (given: TuiEventHandlers) => { h = given; base.start(given); } };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={80} rows={24} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await queueWhileBusy(stdin, lastFrame, ["second task", "third task"]);
    h!.onApproval({ id: "a1", command: "npm test", risk: "high", allowedDecisions: ["deny", "once"], workspaceContained: true, fromLocalGate: true });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("2 messages wait · Next: second task"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("npm test");
    expect(frame).toMatch(/Yes/u);
    expect(frame.split("\n").length).toBeLessThanOrEqual(24);
  });

  it("alt+↑ pops the MOST RECENT queued item into the composer and releases its slot", async () => {
    const pending: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { pending.push(fn); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await queueWhileBusy(stdin, lastFrame, ["second task", "third task"]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/then {3,}third task/u));
    stdin.write("\u001B[1;3A"); // alt+↑
    // The newest item leaves the queue and lands in the composer as an editable draft.
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/then {3,}third task/u));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("third task")); // now the composer draft
    expect(lastFrame() ?? "").toMatch(/goes out next {3}second task/u); // older item keeps its turn
  });

  it("adopts the CONTROLLER's turn queue when it exposes one (one queue — /queue sees what the App runs)", async () => {
    const turnQueue = createTuiTurnQueue();
    let h: TuiEventHandlers | undefined;
    const submitted: string[] = [];
    const controller: ChatTuiController & { readonly turnQueue: TuiTurnQueue } = {
      turnQueue,
      start(handlers) {
        h = handlers;
        handlers.onStatus({ statusLabel: "ready", busy: false });
      },
      submit(text) {
        submitted.push(text);
        h?.onStatus({ busy: true, statusLabel: "agent working" });
      },
      interrupt() {
        h?.onStatus({ busy: false, statusLabel: "interrupted" });
      },
      resolveApproval() {},
      stop() {}
    };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("first job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
    stdin.write("\r");
    // Synchronize on the RENDERED busy placeholder (a committed frame), not the spy — React commits
    // the composer clear asynchronously, and typing before the commit would append to the old draft.
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    expect(submitted).toEqual(["first job"]);
    stdin.write("second job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second job"));
    stdin.write("\r");
    // The queued follow-up lives in the CONTROLLER's queue instance — exactly what /queue snapshots.
    await vi.waitFor(() => expect(turnQueue.snapshot().items.map((i) => i.input)).toEqual(["second job"]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/goes out next {3}second job/u)); // rendered from that same instance
    expect(turnQueue.snapshot().activeTurn).toBe(true); // busy mirrored for an honest /queue status
    stdin.write("\u001B"); // Esc interrupts the active turn → the queue must HOLD (finding 29)
    // The queue HOLDS after Esc — "your next message steers from here" stays true; nothing
    // auto-runs behind the user's back (an interrupt is not a turn completion).
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/Esc stops|esc to interrupt/iu));
    await pause();
    expect(submitted).toEqual(["first job"]);
    expect(turnQueue.size()).toBe(1);
    // A GENUINE completion (the controller's settledTurn frame) drains exactly one queued item.
    h?.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(submitted).toEqual(["first job", "second job"]));
    expect(turnQueue.size()).toBe(0);
  });

  it("a busy:false frame WITHOUT settledTurn (a slash settling mid-turn, a stale abort) never drains the queue", async () => {
    const turnQueue = createTuiTurnQueue();
    let h: TuiEventHandlers | undefined;
    const submitted: string[] = [];
    const controller: ChatTuiController & { readonly turnQueue: TuiTurnQueue } = {
      turnQueue,
      start(handlers) {
        h = handlers;
        handlers.onStatus({ statusLabel: "ready", busy: false });
      },
      submit(text) {
        submitted.push(text);
        h?.onStatus({ busy: true, statusLabel: "agent working" });
      },
      interrupt() {},
      resolveApproval() {},
      stop() {}
    };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("first job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    stdin.write("second job");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second job"));
    stdin.write("\r");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));
    // The finding-9 bug class: a busy:false edge that is NOT a completion (old drains fired here,
    // launching a second CONCURRENT turn under the one still streaming).
    h?.onStatus({ busy: false, statusLabel: "ready" });
    await pause();
    expect(submitted).toEqual(["first job"]); // held — no concurrent second turn
    expect(turnQueue.size()).toBe(1);
    // The genuine settle frame still drains it.
    h?.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(submitted).toEqual(["first job", "second job"]));
  });

  it("W1-13 — a big paste queued while busy drains with the SHORT token echo; the model still gets the full payload", async () => {
    const pending: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { pending.push(fn); } });
    const submitted: string[] = [];
    const origSubmit = controller.submit.bind(controller);
    controller.submit = (text) => { submitted.push(text); origSubmit(text); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("first task");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first task"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(EMPTY_WHILE_IT_WORKS));
    // A 9-line paste lands as ONE input chunk → collapses to an atomic token in the composer.
    const paste = Array.from({ length: 9 }, (_, i) => `log line ${i} SECRET_MARKER_${i}`).join("\n");
    stdin.write(paste);
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("[9 pasted lines]"));
    stdin.write("\r");
    // It waits as the same one word, however many lines it has.
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/goes out next {4}9 pasted lines/u));
    expect(lastFrame() ?? "").not.toContain("SECRET_MARKER");
    // Settle the first turn → the queued paste drains: full payload runs, short token echoes.
    while (pending.length > 0) { pending.shift()!(); }
    await vi.waitFor(() => expect(submitted).toHaveLength(2));
    expect(submitted[1]).toContain("SECRET_MARKER_7"); // the model gets the EXPANDED payload
    const frame = lastFrame() ?? "";
    expect(frame).toContain("[9 pasted lines]"); // the echo keeps the token line
    expect(frame).not.toContain("SECRET_MARKER_7"); // …and the raw lines never flood the scrollback
  });
});

describe("ChatApp — exit epilogue truthfulness (finding 32)", () => {
  /**
   * A controller with a REAL backend seam (dispatchSlash defined — the epilogue's non-demo guard)
   * whose handlers the test can drive directly: push transcript messages, then signal exit.
   */
  function createExitProbeController(): ChatTuiController & { fire: (fn: (h: TuiEventHandlers) => void) => void } {
    let handlers: TuiEventHandlers | undefined;
    return {
      start(h) {
        handlers = h;
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      stop() {},
      submit() {},
      interrupt() {},
      resolveApproval() {},
      dispatchSlash() {},
      fire(fn) {
        if (handlers !== undefined) {
          fn(handlers);
        }
      },
    };
  }

  it("says that the chat is saved only when a durable record has a saved turn", async () => {
    bindLiveChatSession({}, { sessionId: "chat-epilogue-durable", recordId: "rec-epilogue-durable" });
    const controller = createExitProbeController();
    const { frames } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    controller.fire((h) => h.onMessage({ id: "u1", role: "user", text: "write the migration plan" }));
    await tick();
    controller.fire((h) => h.onExit());
    await vi.waitFor(() =>
      expect(frames.join("\n")).toContain(
        'Saved. To go on with this chat: omega -c\n'
      )
    );
  });

  it("says 'not saved' when the last transcript write did not land", async () => {
    bindLiveChatSession({}, { sessionId: "chat-epilogue-unsaved", recordId: "rec-epilogue-unsaved" });
    const controller = createExitProbeController();
    render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    controller.fire((h) => h.onMessage({ id: "u1", role: "user", text: "a turn whose write failed" }));
    await tick();
    const text = readTuiExitEpilogue(controller, "failed");
    expect(text).toContain(SAVE_DID_NOT_FINISH);
    expect(text).not.toContain("Saved. ");
  });

  it("stays silent on a zero-turn exit — slash echoes are not saved turns (line-mode parity)", async () => {
    bindLiveChatSession({}, { sessionId: "chat-epilogue-empty", recordId: "rec-epilogue-empty" });
    const controller = createExitProbeController();
    const { frames } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    // Only command echoes in the transcript — the durable record never got a turn.
    controller.fire((h) => h.onMessage({ id: "u1", role: "user", text: "/status" }));
    await tick();
    controller.fire((h) => h.onExit());
    await pause();
    expect(frames.join("\n")).not.toMatch(/Saved\. |Not saved: /u);
  });

  it("says the truth for an ephemeral (store-create-failed) record instead of promising --continue", async () => {
    bindLiveChatSession({}, { sessionId: "chat-epilogue-eph", recordId: "chat-ephemeral-chat-epilogue-eph" });
    const controller = createExitProbeController();
    const { frames } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    controller.fire((h) => h.onMessage({ id: "u1", role: "user", text: "a real turn that could not persist" }));
    await tick();
    controller.fire((h) => h.onExit());
    await vi.waitFor(() =>
      expect(frames.join("\n")).toContain(
        "Not saved: Omega could not write to its folder of saved chats."
      )
    );
    expect(frames.join("\n")).not.toContain("Saved. ");
  });

  it("ends with that one line, without figures: the bottom rows and /cost have them", async () => {
    bindLiveChatSession({}, { sessionId: "chat-epilogue-stats", recordId: "rec-epilogue-stats" });
    const controller = createExitProbeController();
    const { frames } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    controller.fire((h) => h.onMessage({ id: "u1", role: "user", text: "patch the parser" }));
    controller.fire((h) => h.onStatus({ inputTokens: 12_000, outputTokens: 6_000, costPriced: true, costUsd: 0.0421 }));
    controller.fire((h) =>
      h.onMessage({
        id: "t1",
        role: "tool",
        text: "",
        // `edit_file` is the real writer; files-touched reads writer cards only (F28 follow-up).
        tool: { name: "edit_file", state: "ok", output: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@\n+y\n" },
      })
    );
    await tick();
    controller.fire((h) => h.onExit());
    await vi.waitFor(() => {
      const out = frames.join("\n");
      expect(out).toContain('Saved. To go on with this chat: omega -c\n');
    });
    expect(frames.join("\n")).not.toMatch(/18\.0k tokens|file touched/u);
  });
});

describe("ChatApp — first-touch /undo hint reads writer cards on BOTH sides of the turn (F28 follow-up)", () => {
  it("an earlier shell `git diff` does not raise the baseline and silence the turn that really edited", async () => {
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start(h) {
        handlers = h;
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      stop() {},
      submit() {},
      interrupt() {},
      resolveApproval() {},
    };
    const { frames, stdin, lastFrame } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    const h = (): TuiEventHandlers => handlers!;
    // The hint is one of the rows that only the detailed view shows.
    await submitSlashLine(stdin, lastFrame, "/verbose on");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("output mode: verbose"));
    const shellDiff = [
      "diff --git a/calc.js b/calc.js", "--- a/calc.js", "+++ b/calc.js", "@@ -1 +1 @@", "-return a - b;", "+return a + b;",
      "diff --git a/calc.test.js b/calc.test.js", "--- a/calc.test.js", "+++ b/calc.test.js", "@@ -1 +1,2 @@", " test(add);", "+test(sub);",
    ].join("\n");

    // Turn 1 — read-only: the shell prints a two-file diff. No write, so no hint (GATE-CT-013).
    h().onMessage({ id: "u1", role: "user", text: "what changed?" });
    h().onStatus({ busy: true, statusLabel: "working" });
    await tick();
    h().onMessage({ id: "t1", role: "tool", text: "", tool: { name: "shell", state: "ok", detail: "git diff", output: shellDiff } });
    await tick();
    h().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await pause();
    expect(frames.join("\n")).not.toContain("this reply changed files");

    // Turn 2 — the agent edits ONE file. The baseline taken at this turn's start must not count the shell's
    // two files, or 1 written file never exceeds it and the hint stays silent on a real first edit.
    h().onMessage({ id: "u2", role: "user", text: "fix it" });
    h().onStatus({ busy: true, statusLabel: "working" });
    await tick();
    h().onMessage({
      id: "t2",
      role: "tool",
      text: "",
      tool: { name: "edit_file", state: "ok", output: "diff --git a/calc.js b/calc.js\n--- a/calc.js\n+++ b/calc.js\n@@ -1 +1 @@\n-return a - b;\n+return a + b;" },
    });
    await tick();
    h().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(frames.join("\n")).toContain("this reply changed files"));
  });
});

describe("ChatApp — transcript pager + /copy + /raw (W2-03)", () => {
  /** A backend-seamed controller (dispatchSlash present) whose durable record the test scripts. */
  function createPagerRecordController(durable: readonly TuiMessage[]): ChatTuiController & {
    fire: (fn: (h: TuiEventHandlers) => void) => void;
  } {
    let handlers: TuiEventHandlers | undefined;
    return {
      start(h) {
        handlers = h;
        h.onStatus({ statusLabel: "ready", busy: false });
      },
      stop() {},
      submit() {},
      interrupt() {},
      resolveApproval() {},
      dispatchSlash() {},
      loadSessionTranscript: async () => durable,
      fire(fn) {
        if (handlers !== undefined) {
          fn(handlers);
        }
      },
    };
  }

  it("Ctrl-T opens the pager over the composer and q closes it", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("\x14"); // Ctrl-T
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("transcript · 0 entries"));
    expect(lastFrame() ?? "").toContain("nothing here yet — say something first.");
    expect(lastFrame() ?? "").toContain("nothing in the saved record yet"); // demo run — no record claim
    stdin.write("q");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    expect(lastFrame() ?? "").not.toContain("transcript · 0 entries");
  });

  it("Ctrl-T then ONE Esc closes the pager (the footer's promise holds for Esc too)", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("\x14"); // Ctrl-T
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Esc closes"));
    stdin.write("\u001b");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    expect(lastFrame() ?? "").not.toContain("Esc closes");
  });

  it("Ctrl-T after a turn shows the numbered conversation entries", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("hello there");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello there"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("streamed"));
    stdin.write("\x14"); // Ctrl-T
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("── 1 · user ──"));
    expect(lastFrame() ?? "").toContain("hello there");
    expect(lastFrame() ?? "").toContain("· assistant");
  });

  it("/copy delivers the latest reply through the injected clipboard seam with a true receipt", async () => {
    const copied: string[] = [];
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        copyToClipboard={(text) => { copied.push(text); return "clipboard"; }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("hello there");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello there"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("streamed"));
    await submitSlashLine(stdin, lastFrame, "/copy");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("✓ Copied the answer (entry "));
    expect(lastFrame() ?? "").toContain("to the clipboard");
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain("streamed");
  });

  it("/copy with nothing to copy fails honestly (no clipboard call)", async () => {
    const copied: string[] = [];
    const controller = createBackendSlashProbeController(); // no replies, no backend record
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        copyToClipboard={(text) => { copied.push(text); return "clipboard"; }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/copy");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("nothing to copy yet — no assistant reply"));
    expect(copied).toHaveLength(0);
  });

  it("/copy <n> pulls the EXACT saved source from the durable record (collapsed paste echo expands)", async () => {
    bindLiveChatSession({}, { sessionId: "chat-pager-rec", recordId: "rec-pager-rec" });
    const copied: string[] = [];
    const controller = createPagerRecordController([
      { id: "d1", role: "user", text: "full line1\nfull line2" },
    ]);
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        copyToClipboard={(text) => { copied.push(text); return "clipboard"; }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    controller.fire((h) => h.onMessage({ id: "u1", role: "user", text: "[2 pasted lines]" }));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[2 pasted lines"));
    await submitSlashLine(stdin, lastFrame, "/copy 1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("(entry 1, "));
    expect(lastFrame() ?? "").toContain("to the clipboard.");
    expect(copied).toEqual(["full line1\nfull line2"]);
    // and the pager itself claims the record provenance
    stdin.write("\x14");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("from the saved session record"));
  });

  it("/raw toggles raw-source mode with a receipt scoped to the pager", async () => {
    const controller = createBackendSlashProbeController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/raw");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("raw mode ON — the transcript pager (Ctrl-T)"));
    await submitSlashLine(stdin, lastFrame, "/raw off");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("raw mode off"));
  });

  it("/raw --json reports without flipping, and an unknown /raw argument changes nothing (f0009)", async () => {
    const controller = createBackendSlashProbeController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/raw --json");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('"changed":false'));
    expect(lastFrame() ?? "").toContain('"on":false');
    expect(lastFrame() ?? "").not.toContain("raw mode ON");
    await submitSlashLine(stdin, lastFrame, "/raw maybe");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('/raw doesn\'t understand "maybe"'));
    expect((lastFrame() ?? "").replace(/\s+/gu, " ")).toContain("Nothing was changed");
    // Still off: the pager header carries no RAW tag.
    stdin.write("\x14");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("transcript ·"));
    expect(lastFrame() ?? "").not.toContain("· RAW");
    expect(controller.submitted).not.toHaveBeenCalled();
  });

  it("/copy --json copies and answers with the omega-chat-copy/v0 JSON receipt (f0003)", async () => {
    const copied: string[] = [];
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={200}
        copyToClipboard={(text) => { copied.push(text); return "clipboard"; }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("hello there");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello there"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("streamed"));
    await submitSlashLine(stdin, lastFrame, "/copy --json");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain('"protocol":"omega-chat-copy/v0"'));
    expect(lastFrame() ?? "").toContain('"status":"copied"');
    expect(lastFrame() ?? "").not.toContain("usage: /copy");
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain("streamed");
  });
});

describe("ChatApp — W2-06 probe-first /mcp add (bridge-now offer)", () => {
  const makeProbeController = () => {
    const probed: Array<{ name: string }> = [];
    const reconnected: string[] = [];
    const base = createMockTuiController({ schedule: (fn) => { fn(); } });
    const controller: ChatTuiController = {
      ...base,
      probeAddMcpServer: async (entry) => {
        probed.push({ name: entry.name });
        return {
          ok: true,
          connected: true,
          name: entry.name,
          toolCount: 2,
          toolNames: ["search", "write"],
          latencyMs: 42,
          note: `✓ "${entry.name}" is connected: 2 tools. Use them in this chat?`
        };
      },
      reconnectMcp: async (target) => {
        reconnected.push(target ?? "");
        return { ok: true, note: `reconnected "${target}" → +2 tools (gated). Callable now — no restart.` };
      }
    };
    return { controller, probed, reconnected };
  };

  it("probes BEFORE saving, renders the bridge-now offer, and 'y' bridges via the existing reconnect", async () => {
    const { controller, probed, reconnected } = makeProbeController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/mcp add demo npx -y pkg");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Use them in this chat?"));
    expect(lastFrame() ?? "").toContain('Connecting to "demo"…');
    expect(probed).toEqual([{ name: "demo" }]); // the probe ran with the parsed entry
    // Answer Y through the composer — the offer consumes it and runs the real reconnect path.
    stdin.write("y");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("y")); // the DRAFT holds the answer (not the offer copy)
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`"demo" is ready. Omega can use its tools from now on.`));
    expect(reconnected).toEqual(["demo"]);
  });

  it("'select' lists the probed tools and re-asks; a non-answer input dismisses the offer", async () => {
    const { controller, reconnected } = makeProbeController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/mcp add demo npx -y pkg");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Use them in this chat?"));
    stdin.write("select");
    await vi.waitFor(() => expect(messageBoxText(lastFrame() ?? "")).toBe("select")); // the DRAFT holds the answer (not the offer copy)
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`"demo" has 2 tools: search, write.`));
    // A non-answer dismisses the offer (and the input routes as a normal message).
    stdin.write("carry on with the task");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("carry on with the task"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`"demo" comes with the next chat.`));
    expect(reconnected).toEqual([]); // nothing bridged without an explicit Y
  });
});

describe("ChatApp — W3-05 directory trust ceremony (seam)", () => {
  it("mounts the ceremony; remember + ONE Enter records 'trusted' with a receipt and closes to full posture", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-app-trust-t-"));
    try {
      const env = { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv;
      const ceremony = buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" });
      const controller = createMockTuiController({ schedule: () => {} });
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100}
          trustCeremony={ceremony} workspaceRoot={ws} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/use the internet\.|before it runs a command\./u)); // what a yes allows is named
      // A bare letter is the user talking, never a decision (`consent-gesture.ts`). TUI-B08 (X16): Yes is marked, ONE Enter
      // answers, and the answer is kept. The second confirming Enter is gone: it was the Enter the user meant for their message.
      const flattenFrame = (value: string): string =>
        value.replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ").trim();
      await promptTakesEnter();
      expect(flattenFrame(lastFrame() ?? "")).toContain("❯ Yes");
      expect(flattenFrame(lastFrame() ?? "")).not.toContain("counts for this chat only");
      expect(lastFrame() ?? "").toMatch(/do you trust the folder/i); // nothing decided yet
      await promptTakesEnter(); // an answer that is saved counts once it was on the screen
      stdin.write("\r");
      // Waiting on the FRAME closing waits for the render flush (the store write is synchronous).
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?")); // the start's safety line says the rest
      expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i); // ceremony closed
      // The decision is persisted with a verifying receipt → full posture on the next resolve.
      const res = resolveDirectoryTrust({ workspaceRoot: ws, env });
      expect(res.decision).toBe("trusted");
      expect(res.posture).toBe("full");
      expect(res.chainOk).toBe(true);
      unmount();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  // T4b — the ceremony REPLACES the composer, and its own hint row promises "your typing is kept for
  // your next message". It was not: `onStrayInput` was wired for the approval overlay and not for this
  // one, so a sentence typed at a first-run trust prompt was measured as draft "" once it closed. A
  // promise the UI makes in words is a contract; this pins it.
  it("keeps the sentence the ceremony interrupted — it reaches the composer draft", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-app-trust-draft-"));
    try {
      const env = { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv;
      const ceremony = buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" });
      const controller = createMockTuiController({ schedule: () => {} });
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100}
          trustCeremony={ceremony} workspaceRoot={ws} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
      stdin.write("run the tests first");
      await promptTakesEnter();
      stdin.write("\x1b"); // Esc → "decide later": the card closes without deciding anything
      await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
      // the sentence survived the prompt that interrupted it, and is waiting in the composer
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("run the tests first"));
      // TUI-B08 (X15) — reduced for THIS session, and nothing saved (the next launch asks again)
      expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", inHand: true });
      expect(existsSync(path.join(env.OMEGA_HOME!, "directory-trust", "decisions.json"))).toBe(false);
      unmount();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  // TUI-B08 (X15, audit FR-06) — Esc RECORDED `reduced`, so a reflex key dropped AGENTS.md from every later
  // session here with no notice. It now decides nothing: reduced for this session, nothing saved.
  it("Esc is 'decide later': reduced for this session, nothing recorded, and it says so", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-app-trust-r-"));
    try {
      const env = { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv;
      const ceremony = buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" });
      const controller = createMockTuiController({ schedule: () => {} });
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100}
          trustCeremony={ceremony} workspaceRoot={ws} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
      await promptTakesEnter();
      stdin.write("\x1b"); // Esc → decide later (never a blank accept, never a saved decision)
      await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i)); // ceremony closed
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      const res = resolveDirectoryTrust({ workspaceRoot: ws, env });
      expect(res).toMatchObject({ decision: "reduced", posture: "reduced", inHand: true });
      expect(existsSync(path.join(env.OMEGA_HOME!, "directory-trust", "decisions.json"))).toBe(false);
      unmount();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  // F29 — the store is machine-global; its write can fail. The choice just made must still apply to
  // this session (a `reduced` keeps withholding relaxations), be said ONCE as a plain line, and never
  // bring the ceremony back. It used to say that the answer was kept, whatever was chosen,
  // and leave the directory undecided — which allows relaxations.
  it("a choice that cannot be saved still applies for this session, is said once, and is not re-asked", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-app-trust-unsaved-"));
    try {
      const home = path.join(ws, "omega-home");
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, "directory-trust"), "a file where the store directory should be");
      const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
      const ceremony = buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" });
      const controller = createMockTuiController({ schedule: () => {} });
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100}
          trustCeremony={ceremony} workspaceRoot={ws} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
      await promptTakesEnter();
      stdin.write("\x1b[B");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Not now"));
      await promptTakesEnter(); // an answer that is saved counts once it was on the screen
      stdin.write("\r");
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Not trusted in this chat/));
      const flat = (lastFrame() ?? "").replace(/\s+/gu, " ");
      expect(flat).toContain("could not keep your answer (the trust log's folder is not a directory)");
      expect(flat).not.toContain(home); // a plain reason, not an errno and an absolute path
      expect(flat.match(/Not trusted/g)).toHaveLength(1); // one line, and not that it holds from now on
      expect(flat).not.toMatch(/do you trust the folder/i);
      expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", inHand: true });
      expect(shouldRunDirectoryTrustCeremony({ workspaceRoot: ws, env })).toBe(false);
      expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
      unmount();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
