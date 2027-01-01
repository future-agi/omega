import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const savedCiEnv = vi.hoisted(() => {
  const saved = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
  };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { render as inkRender } from "ink";

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createTuiTurnQueue, type TuiTurnQueue } from "./turn-queue.js";
import {
  createSteerRegistry,
  formatSteerIdleNotice,
  formatSteerRegisteredReceipt,
  type SteerTarget,
  type TuiSteerAck,
} from "../steer-delivery.js";
import {
  applyTuiEvent,
  boundPendingBusyEchoes,
  initialTuiState,
  partitionActiveTurnEchoes,
} from "./state.js";
import { omegaBegins } from "./who-speaks.js";
import { questionAbove } from "./use-question-under-list.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
});

const READY_STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/gu, "");
}

function createHarnessController(
  turnQueue: TuiTurnQueue,
  options: { readonly steerable?: () => boolean } = {},
) {
  let handlers: TuiEventHandlers | undefined;
  let busy = false;
  const submitted: string[] = [];
  const registry = createSteerRegistry();
  const canSteer = (): boolean => busy && (options.steerable?.() ?? true);

  const register = (
    target: SteerTarget,
    text: string,
    display?: string,
    echoId?: string,
  ): TuiSteerAck => {
    const body = text.trim();
    if (body.length === 0 || !canSteer()) {
      return { registered: false, receipt: formatSteerIdleNotice() };
    }
    registry.register({
      ownerId: 1,
      text: body,
      ...(display !== undefined ? { display } : {}),
      ...(echoId !== undefined ? { echoId } : {}),
      target,
      nowMs: Date.now(),
    });
    return { registered: true, receipt: formatSteerRegisteredReceipt(target) };
  };

  const controller = {
    turnQueue,
    start(h: TuiEventHandlers) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    submit(text: string) {
      submitted.push(text);
      busy = true;
      handlers?.onStatus({ busy: true, statusLabel: "agent working" });
    },
    interrupt() {
      busy = false;
      handlers?.onStatus({ busy: false, statusLabel: "interrupted" });
    },
    resolveApproval() {},
    stop() {},
    steer: (text: string, display?: string, echoId?: string) =>
      register({ kind: "turn" }, text, display, echoId),
    steerMember: (role: string, text: string, display?: string, echoId?: string) =>
      register({ kind: "society", role }, text, display, echoId),
    canSteerNow: canSteer,
    takePendingSteers: () => registry.flush().map((item) => item.text),
    takePendingSteerRecords: () => registry.flush(),
  } as unknown as ChatTuiController;

  return {
    controller,
    submitted,
    registry,
    handlers: () => handlers,
    deliverSteers() {
      const taken = registry.deliverTurnBoundary(1);
      for (const delivery of taken) {
        if (delivery.steer.echoId !== undefined) {
          handlers?.onLocalEchoUpdate?.(delivery.steer.echoId, "delivered");
        }
      }
      return taken;
    },
    settleTurn(reply: string) {
      busy = false;
      handlers?.onStreamDelta(reply);
      handlers?.onStreamEnd();
      handlers?.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    },
  };
}

const tick = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("Live busy chat message delivery (Section 3.1)", () => {
  it("Enter while busy echoes immediately with `waits` and drains once without double echo", async () => {
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue);
    const app = render(
      <ChatApp controller={harness.controller} initialStatus={READY_STATUS} fullscreen />,
    );
    await tick();

    // Turn 1 starts and holds busy.
    app.stdin.write("build neon district");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["build neon district"]));

    // Enter while busy: message appears in transcript IMMEDIATELY with quiet `waits` label.
    app.stdin.write("why did few failed?");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("why did few failed?");
      expect(frame).toContain("waits");
    });
    expect(harness.submitted).toEqual(["build neon district"]);

    // Turn 1 settles -> queued turn drains ONCE, clears `waits`, NEVER double-echoes.
    harness.settleTurn("Started the team.");
    await vi.waitFor(() =>
      expect(harness.submitted).toEqual(["build neon district", "why did few failed?"]),
    );
    await tick(60);

    const frameAfter = stripAnsi(app.lastFrame() ?? "");
    const matches = frameAfter.match(/why did few failed\?/gu) ?? [];
    expect(matches).toHaveLength(1);
    expect(frameAfter).not.toContain("waits");
  });

  it("Ctrl+S while busy echoes user words immediately with `Omega has it` and clears on steer delivery", async () => {
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue, { steerable: () => true });
    const app = render(
      <ChatApp controller={harness.controller} initialStatus={READY_STATUS} fullscreen />,
    );
    await tick();

    app.stdin.write("start work");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["start work"]));

    // Ctrl+S while busy: user words MUST appear in transcript immediately with `Omega has it`.
    app.stdin.write("focus on physics and tell me status");
    await tick();
    app.stdin.write("\x13"); // Ctrl+S
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("focus on physics and tell me status");
      expect(frame).toContain("Omega has it");
    });

    // Deliver steer -> label clears, user words remain in transcript (never lost!).
    const delivered = harness.deliverSteers();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.steer.text).toBe("focus on physics and tell me status");
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("focus on physics and tell me status");
      expect(frame).not.toContain("Omega has it");
    });
  });

  it("Ctrl+S with empty composer promotes queued row in place without duplicating it", async () => {
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue, { steerable: () => true });
    const app = render(
      <ChatApp controller={harness.controller} initialStatus={READY_STATUS} fullscreen />,
    );
    await tick();

    app.stdin.write("first turn");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["first turn"]));

    // Queue via Enter -> echoed once with `waits`.
    app.stdin.write("check weather module");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("check weather module");
      expect(frame).toContain("waits");
    });

    // Ctrl+S on empty composer -> promotes the SAME row to `Omega has it`, no duplicate row!
    app.stdin.write("\x13");
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("Omega has it");
      expect(frame).not.toContain("waits");
    });
    const frame = stripAnsi(app.lastFrame() ?? "");
    expect(frame.match(/check weather module/gu) ?? []).toHaveLength(1);
    expect(queue.size()).toBe(0);
  });

  it("Ctrl+S while non-steerable falls back honestly to `waits` with a single user row", async () => {
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue, { steerable: () => false });
    const app = render(
      <ChatApp controller={harness.controller} initialStatus={READY_STATUS} fullscreen />,
    );
    await tick();

    app.stdin.write("run shell");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["run shell"]));

    app.stdin.write("after shell finishes");
    await tick();
    app.stdin.write("\x13");
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("after shell finishes");
      expect(frame).toContain("waits");
    });
    expect(queue.size()).toBe(1);
    harness.settleTurn("Done.");
    await vi.waitFor(() =>
      expect(harness.submitted).toEqual(["run shell", "after shell finishes"]),
    );
    await tick(60);
    const frameAfter = stripAnsi(app.lastFrame() ?? "");
    expect(frameAfter.match(/after shell finishes/gu) ?? []).toHaveLength(1);
    expect(frameAfter).not.toContain("waits");
  });

  it("Esc before delivery marks queued and undelivered steer rows `back in the box` and restores composer", async () => {
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue, { steerable: () => true });
    const app = render(
      <ChatApp controller={harness.controller} initialStatus={READY_STATUS} fullscreen />,
    );
    await tick();

    app.stdin.write("slow work");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["slow work"]));

    // Queue a message with Enter (`waits`), then steer another with Ctrl+S (`Omega has it`).
    app.stdin.write("queued question");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(stripAnsi(app.lastFrame() ?? "")).toContain("waits"));

    app.stdin.write("steered note");
    await tick();
    app.stdin.write("\x13");
    await vi.waitFor(() => expect(stripAnsi(app.lastFrame() ?? "")).toContain("Omega has it"));

    // Esc interrupts and flushes both back to composer; transcript marks them `back in the box`.
    app.stdin.write("\x1b");
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("back in the box");
      expect(frame).not.toContain("waits");
      expect(frame).not.toContain("Omega has it");
    });
    expect(queue.size()).toBe(0);
    expect(harness.submitted).toEqual(["slow work"]);
  });

  it("reducer keeps stable row id on updateLocalEcho (no duplicate row, compatible with scrolled-up New message)", () => {
    let state = initialTuiState(READY_STATUS);
    state = applyTuiEvent(state, {
      type: "localEcho",
      text: "why did few failed?",
      echoId: "echo-1",
      delivery: "waiting",
    });
    expect(state.messages).toHaveLength(1);
    const originalId = state.messages[0]!.id;
    expect(state.messages[0]!.delivery).toBe("waiting");

    // Same echoId via localEcho updates in place (idempotent).
    state = applyTuiEvent(state, {
      type: "localEcho",
      text: "why did few failed?",
      echoId: "echo-1",
      delivery: "steering",
      steered: true,
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]!.id).toBe(originalId);
    expect(state.messages[0]!.delivery).toBe("steering");
    expect(state.messages[0]!.steered).toBe(true);

    // updateLocalEcho transitions to delivered in place, preserving id.
    const rewritesBefore = state.rowRewrites;
    state = applyTuiEvent(state, {
      type: "updateLocalEcho",
      echoId: "echo-1",
      delivery: "delivered",
    });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]!.id).toBe(originalId);
    expect(state.messages[0]!.delivery).toBe("delivered");
    expect(state.rowRewrites).toBe(rewritesBefore + 1);

    // Subsequent assistant reply lands as a brand-new role:"assistant" message (triggers New message when scrolled up).
    state = applyTuiEvent(state, {
      type: "streamDelta",
      text: "police.js and weather.js hit a rate limit.",
    });
    state = applyTuiEvent(state, { type: "streamEnd" });
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]!.role).toBe("assistant");
    expect(state.messages[1]!.text).toContain("police.js");
  });

  it("loadTranscript preserves pending waiting and steering local echoes without duplicating delivered ones", () => {
    let state = initialTuiState(READY_STATUS);
    state = applyTuiEvent(state, {
      type: "localEcho",
      text: "already sent",
      echoId: "echo-done",
      delivery: "delivered",
    });
    state = applyTuiEvent(state, {
      type: "localEcho",
      text: "waiting question",
      echoId: "echo-wait",
      delivery: "waiting",
    });
    state = applyTuiEvent(state, {
      type: "localEcho",
      text: "live steer note",
      echoId: "echo-steer",
      delivery: "steering",
      steered: true,
    });

    state = applyTuiEvent(state, {
      type: "loadTranscript",
      messages: [
        { id: "s-1", role: "user", text: "already sent" },
        { id: "s-2", role: "assistant", text: "Working on it." },
      ],
    });
    expect(state.messages.map((m) => m.text)).toEqual([
      "already sent",
      "Working on it.",
      "waiting question",
      "live steer note",
    ]);
    expect(state.messages.find((m) => m.echoId === "echo-wait")?.delivery).toBe("waiting");
    expect(state.messages.find((m) => m.echoId === "echo-steer")?.delivery).toBe("steering");
  });

  it("questionAbove excludes queued waiting rows so the active running question stays pinned", () => {
    const pinned = questionAbove(
      [
        { id: "u-1", role: "user", text: "build the game", delivery: "delivered" },
        { id: "u-2", role: "user", text: "queued follow-up", delivery: "waiting" },
        { id: "u-3", role: "user", text: "cancelled", delivery: "restored" },
        { id: "u-4", role: "user", text: "removed", delivery: "refused" },
      ],
      80,
    );
    expect(pinned?.text).toBe("build the game");
  });

  it("/queue remove and /queue clear mark echoed waiting rows `not sent` instead of `back in the box`", async () => {
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue);
    const app = render(
      <ChatApp controller={harness.controller} initialStatus={READY_STATUS} fullscreen />,
    );
    await tick();

    app.stdin.write("active work");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["active work"]));

    app.stdin.write("drop one");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(queue.size()).toBe(1));

    app.stdin.write("drop two");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(queue.size()).toBe(2));

    const [first] = queue.snapshot().items;
    expect(first).toBeDefined();
    queue.remove(first!.id);
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("drop one");
      expect(frame).toContain("not sent");
      expect(frame).not.toContain("back in the box");
    });

    queue.clear();
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("drop two");
      expect(frame.match(/not sent/gu) ?? []).toHaveLength(2);
      expect(frame).not.toContain("back in the box");
    });
  });

  it("late steer deferred to queue stays `waits` across earlier turn settle until actually drained", async () => {
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue, { steerable: () => true });
    const app = render(
      <ChatApp controller={harness.controller} initialStatus={READY_STATUS} fullscreen />,
    );
    await tick();

    // Turn 1 starts busy.
    app.stdin.write("turn one");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["turn one"]));

    // Queue an earlier message ahead of the late steer.
    app.stdin.write("queued first");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(queue.size()).toBe(1));

    // User sends a late Ctrl+S steer (`Omega has it`).
    app.stdin.write("late steer note");
    await tick();
    app.stdin.write("\x13");
    await vi.waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      expect(frame).toContain("late steer note");
      expect(frame).toContain("Omega has it");
    });

    // Simulate queueUndeliveredSteers moving the steer to the queue with echoId BEFORE Turn 1 settles.
    const flushed = harness.registry.flushOwner(1);
    expect(flushed).toHaveLength(1);
    const lateEchoId = flushed[0]!.echoId;
    expect(lateEchoId).toBeDefined();
    const added = queue.add(flushed[0]!.text, flushed[0]!.display, {
      echoOnDrain: false,
      echoId: lateEchoId!,
    });
    expect(added.accepted).toBe(true);
    harness.handlers()?.onLocalEchoUpdate?.(lateEchoId!, "waiting");

    // Turn 1 settles -> drains "queued first", while "late steer note" is STILL waiting in the queue!
    harness.settleTurn("Done turn one.");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["turn one", "queued first"]));
    await tick(60);

    const midFrame = stripAnsi(app.lastFrame() ?? "");
    expect(midFrame).toContain("late steer note");
    expect(midFrame).toContain("waits");
    expect(midFrame).not.toContain("Omega has it");

    // Turn 2 settles -> drains "late steer note" once without duplicating it.
    harness.settleTurn("Done queued first.");
    await vi.waitFor(() =>
      expect(harness.submitted).toEqual(["turn one", "queued first", "late steer note"]),
    );
    await tick(60);

    const endFrame = stripAnsi(app.lastFrame() ?? "");
    expect(endFrame.match(/late steer note/gu) ?? []).toHaveLength(1);
    expect(endFrame).not.toContain("waits");
  });

  it("renders busy Enter & Ctrl+S echoes chronologically BELOW Turn 1 streaming output and keeps permanent order after settle", async () => {
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue, { steerable: () => true });
    const app = render(
      <ChatApp controller={harness.controller} initialStatus={READY_STATUS} fullscreen />,
    );
    await tick();

    // Turn 1 begins and streams active words + a running tool step.
    app.stdin.write("Read spec/db-requirements.md");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["Read spec/db-requirements.md"]));

    harness.handlers()?.onStreamDelta("I'll read the spec now.");
    harness.handlers()?.onTool({
      id: "tool-1",
      name: "file_read",
      detail: "spec/db-requirements.md",
      state: "running",
    });
    await vi.waitFor(() =>
      expect(stripAnsi(app.lastFrame() ?? "")).toContain("I'll read the spec now."),
    );

    // User queues a message via Enter AND sends a Ctrl+S steer while Turn 1 is still streaming.
    app.stdin.write("why did few failed?");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(stripAnsi(app.lastFrame() ?? "")).toContain("waits"));

    app.stdin.write("focus on physics");
    await tick();
    app.stdin.write("\x13");
    await vi.waitFor(() => {
      const liveFrame = stripAnsi(app.lastFrame() ?? "");
      expect(liveFrame).toContain("I'll read the spec now.");
      expect(liveFrame).toContain("why did few failed?");
      expect(liveFrame).toContain("focus on physics");
      expect(liveFrame).toContain("Omega has it");
      // BOTH mid-turn echoes MUST render chronologically BELOW Turn 1's active streaming output!
      const turn1At = liveFrame.indexOf("I'll read the spec now.");
      expect(liveFrame.indexOf("why did few failed?")).toBeGreaterThan(turn1At);
      expect(liveFrame.indexOf("focus on physics")).toBeGreaterThan(turn1At);
      expect(liveFrame.indexOf("Omega reads this")).toBeGreaterThan(turn1At);
    });

    // Deliver the steer into Turn 1 mid-run, then settle Turn 1 with its final answer.
    harness.deliverSteers();
    harness.handlers()?.onTool({
      id: "tool-1",
      name: "file_read",
      detail: "spec/db-requirements.md",
      state: "ok",
    });
    harness.settleTurn(" Turn 1 finished reading the spec.");

    // Turn 1 settles -> queued "why did few failed?" drains as Turn 2.
    await vi.waitFor(() =>
      expect(harness.submitted).toEqual(["Read spec/db-requirements.md", "why did few failed?"]),
    );

    // Turn 2 finishes with its own answer.
    harness.settleTurn("Two agents hit the context limit.");
    await tick(60);

    const settledFrame = stripAnsi(app.lastFrame() ?? "");
    const u1 = settledFrame.indexOf("Read spec/db-requirements.md");
    const a1 = settledFrame.indexOf("Turn 1 finished reading the spec.");
    const steer = settledFrame.indexOf("focus on physics");
    const u2 = settledFrame.indexOf("why did few failed?");
    const a2 = settledFrame.indexOf("Two agents hit the context limit.");
    expect(u1).toBeGreaterThanOrEqual(0);
    expect(a1).toBeGreaterThan(u1);
    expect(steer).toBeGreaterThan(a1);
    expect(u2).toBeGreaterThan(steer);
    expect(a2).toBeGreaterThan(u2);
  });

  it("keeps delivered mid-turn steers chronologically after Turn 1 answer and before queued Turn 2 across streamEnd and status settle", () => {
    // Path 1: Turn 1 settles via streamEnd + status.
    let s1 = initialTuiState({ ...READY_STATUS, busy: true });
    s1 = applyTuiEvent(s1, { type: "localEcho", text: "Turn 1 prompt", echoId: "e1" });
    s1 = applyTuiEvent(s1, { type: "streamDelta", text: "Turn 1 answer" });
    s1 = applyTuiEvent(s1, {
      type: "localEcho",
      text: "Queued Turn 2",
      echoId: "e2",
      delivery: "waiting",
    });
    s1 = applyTuiEvent(s1, {
      type: "localEcho",
      text: "Mid-turn steer",
      echoId: "e3",
      delivery: "steering",
      steered: true,
    });
    s1 = applyTuiEvent(s1, { type: "updateLocalEcho", echoId: "e3", delivery: "delivered" });
    s1 = applyTuiEvent(s1, {
      type: "message",
      message: { id: "r-deliv", role: "system", text: "Omega read this.", steerEchoId: "e3" },
    });
    // While Turn 1 is still active, delivered steer stays below live work and ahead of queued Turn 2.
    const live = partitionActiveTurnEchoes(s1.messages, true);
    expect(live.history.map((m) => m.text)).toEqual(["Turn 1 prompt"]);
    expect(live.pending.map((m) => m.text)).toEqual([
      "Mid-turn steer",
      "Omega read this.",
      "Queued Turn 2",
    ]);
    // Settle Turn 1 -> prompt -> answer -> steer -> queued (and delivery receipt pruned).
    s1 = applyTuiEvent(s1, { type: "streamEnd" });
    s1 = applyTuiEvent(s1, { type: "status", status: { busy: false, settledTurn: true } });
    expect(s1.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      "user:Turn 1 prompt",
      "assistant:Turn 1 answer",
      "user:Mid-turn steer",
      "user:Queued Turn 2",
    ]);
    // Drain Turn 2 and settle.
    s1 = applyTuiEvent(s1, { type: "updateLocalEcho", echoId: "e2", delivery: "delivered" });
    s1 = applyTuiEvent(s1, { type: "status", status: { busy: true } });
    s1 = applyTuiEvent(s1, { type: "streamDelta", text: "Turn 2 answer" });
    s1 = applyTuiEvent(s1, { type: "streamEnd" });
    expect(s1.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      "user:Turn 1 prompt",
      "assistant:Turn 1 answer",
      "user:Mid-turn steer",
      "user:Queued Turn 2",
      "assistant:Turn 2 answer",
    ]);

    // Path 2: Turn 1 commits via assistant `message` + `status` (no streamEnd).
    let s2 = initialTuiState({ ...READY_STATUS, busy: true });
    s2 = applyTuiEvent(s2, { type: "localEcho", text: "Prompt 1", echoId: "p1" });
    s2 = applyTuiEvent(s2, {
      type: "localEcho",
      text: "Queued 2",
      echoId: "p2",
      delivery: "waiting",
    });
    s2 = applyTuiEvent(s2, {
      type: "localEcho",
      text: "Steer 1",
      echoId: "p3",
      delivery: "steering",
      steered: true,
    });
    s2 = applyTuiEvent(s2, { type: "updateLocalEcho", echoId: "p3", delivery: "delivered" });
    s2 = applyTuiEvent(s2, {
      type: "message",
      message: { id: "a-1", role: "assistant", text: "Answer 1" },
    });
    s2 = applyTuiEvent(s2, { type: "status", status: { busy: false, settledTurn: true } });
    expect(s2.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      "user:Prompt 1",
      "assistant:Answer 1",
      "user:Steer 1",
      "user:Queued 2",
    ]);
  });

  it("bounds pending echoes at 80x24 with 12 queued messages so composer and footer remain visible", async () => {
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue, { steerable: () => true });
    const app = render(
      <ChatApp
        controller={harness.controller}
        initialStatus={READY_STATUS}
        columns={80}
        rows={24}
        fullscreen
      />,
    );
    await tick();

    // Start an active turn.
    app.stdin.write("active turn");
    await tick();
    app.stdin.write("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["active turn"]));

    // Queue 12 follow-up messages while busy.
    for (let i = 1; i <= 12; i += 1) {
      app.stdin.write(`queued item ${i}`);
      await tick(10);
      app.stdin.write("\r");
      await vi.waitFor(() => expect(queue.size()).toBe(i));
    }
    await tick(60);

    const frame = stripAnsi(app.lastFrame() ?? "");
    expect(frame.split("\n").length).toBeLessThanOrEqual(24);
    // Compact overflow summary line + latest 2 pending echoes shown.
    expect(frame).toContain("(+10 more waiting)");
    expect(frame).toContain("queued item 11");
    expect(frame).toContain("queued item 12");
    // Composer queue box and StatusBar footer MUST remain visible inside the 80x24 viewport!
    expect(frame).toContain("goes out next");
    expect(frame).toContain("Write here");
    expect(frame).toContain("Opus 4.8");
    expect(frame).toContain("main");

    // Verify helper directly across heights while keeping linked steer receipts paired.
    const synthetic = Array.from({ length: 12 }, (_, idx) => ({
      id: `q-${idx + 1}`,
      role: "user" as const,
      text: `queued ${idx + 1}`,
      echoId: `e-${idx + 1}`,
      delivery: "waiting" as const,
      pendingTurn: true as const,
    }));
    expect(boundPendingBusyEchoes(synthetic, 12, 40)).toMatchObject({ hiddenCount: 11 });
    expect(boundPendingBusyEchoes(synthetic, 24, 80)).toMatchObject({ hiddenCount: 10 });
    expect(boundPendingBusyEchoes(synthetic, 24, 80).visible.map((m) => m.text)).toEqual([
      "queued 11",
      "queued 12",
    ]);
    expect(boundPendingBusyEchoes(synthetic, 34, 120)).toMatchObject({ hiddenCount: 10 });
    expect(boundPendingBusyEchoes(synthetic, 42, 120)).toMatchObject({ hiddenCount: 9 });
  });

  it("bounds and truncates long waiting echoes at 40x12 and 120x34 so composer and footer never clip", async () => {
    // 40x12 with a 120-char waiting message: single-line truncation keeps composer and bottom row visible.
    const qSmall = createTuiTurnQueue();
    const hSmall = createHarnessController(qSmall, { steerable: () => true });
    const appSmall = render(
      <ChatApp
        controller={hSmall.controller}
        initialStatus={READY_STATUS}
        columns={40}
        rows={12}
        fullscreen
      />,
    );
    await tick();
    appSmall.stdin.write("start");
    await tick();
    appSmall.stdin.write("\r");
    await vi.waitFor(() => expect(hSmall.submitted).toEqual(["start"]));
    const longMsg =
      "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega";
    expect(longMsg.length).toBeGreaterThanOrEqual(120);
    appSmall.stdin.write(longMsg);
    await tick(15);
    appSmall.stdin.write("\r");
    await vi.waitFor(() => expect(qSmall.size()).toBe(1));
    await tick(60);
    const frameSmall = stripAnsi(appSmall.lastFrame() ?? "");
    expect(frameSmall.split("\n").length).toBeLessThanOrEqual(12);
    expect(frameSmall).toContain("…");
    expect(frameSmall).toContain("Opus 4.8");

    // 120x34 with 8 long queued messages: bounded to 2 compact lines + overflow count, composer & footer stay visible.
    const qMed = createTuiTurnQueue();
    const hMed = createHarnessController(qMed, { steerable: () => true });
    const appMed = render(
      <ChatApp
        controller={hMed.controller}
        initialStatus={READY_STATUS}
        columns={120}
        rows={34}
        fullscreen
      />,
    );
    await tick();
    appMed.stdin.write("start");
    await tick();
    appMed.stdin.write("\r");
    await vi.waitFor(() => expect(hMed.submitted).toEqual(["start"]));
    for (let i = 1; i <= 8; i += 1) {
      appMed.stdin.write(`item-${i} ${longMsg}`);
      await tick(10);
      appMed.stdin.write("\r");
      await vi.waitFor(() => expect(qMed.size()).toBe(i));
    }
    await tick(60);
    const frameMed = stripAnsi(appMed.lastFrame() ?? "");
    expect(frameMed.split("\n").length).toBeLessThanOrEqual(34);
    expect(frameMed).toContain("(+6 more waiting)");
    expect(frameMed).toContain("goes out next");
    expect(frameMed).toContain("Opus 4.8");
  });

  it("inline mode bumps rowRewrites on delivered steer settlement so rows never vanish or duplicate, and keeps refused steer reasons", async () => {
    // 1. Reducer unit check: rowRewrites bumps when settling delivered steer, and refused steer reason survives settle!
    let s = initialTuiState({ ...READY_STATUS, busy: true });
    s = applyTuiEvent(s, { type: "localEcho", text: "Prompt 1", echoId: "e1" });
    s = applyTuiEvent(s, { type: "streamDelta", text: "Answer 1" });
    s = applyTuiEvent(s, {
      type: "localEcho",
      text: "Steer 1",
      echoId: "e2",
      delivery: "steering",
      steered: true,
    });
    s = applyTuiEvent(s, { type: "updateLocalEcho", echoId: "e2", delivery: "delivered" });
    const beforeSettle = s.rowRewrites;
    s = applyTuiEvent(s, { type: "streamEnd" });
    expect(s.rowRewrites).toBeGreaterThan(beforeSettle);

    // Refused steer reason MUST NOT be deleted at settle (both with and without steerEchoId).
    let r = initialTuiState({ ...READY_STATUS, busy: true });
    r = applyTuiEvent(r, { type: "localEcho", text: "Prompt 1", echoId: "r1" });
    r = applyTuiEvent(r, {
      type: "localEcho",
      text: "Late steer",
      echoId: "r2",
      delivery: "steering",
      steered: true,
    });
    r = applyTuiEvent(r, { type: "updateLocalEcho", echoId: "r2", delivery: "refused" });
    r = applyTuiEvent(r, {
      type: "message",
      message: {
        id: "refuse-reason",
        role: "system",
        text: "Queue is full (max 12).",
        steerEchoId: "r2",
      },
    });
    r = applyTuiEvent(r, { type: "status", status: { busy: false, settledTurn: true } });
    expect(r.messages.some((m) => m.text.includes("Queue is full"))).toBe(true);

    // 2. Inline-mode (fullscreen=false) real-terminal check via @xterm/headless:
    // clearScreen() + <Static key={resetKey}> redraws cleanly so the You line never vanishes and later rows never duplicate.
    const terminal = new Terminal({
      cols: 100,
      rows: 30,
      scrollback: 200,
      allowProposedApi: true,
      convertEol: true,
    });
    class InlineOut extends EventEmitter {
      readonly isTTY = true;
      readonly columns = 100;
      readonly rows = 30;
      write = (chunk: string): boolean => {
        terminal.write(chunk);
        return true;
      };
    }
    class InlineIn extends EventEmitter {
      readonly isTTY = true;
      #buf: string | null = null;
      setRawMode(): void {}
      setEncoding(): void {}
      ref(): void {}
      unref(): void {}
      resume(): void {}
      pause(): void {}
      read(): string | null {
        const chunk = this.#buf;
        this.#buf = null;
        return chunk;
      }
      send(chunk: string): void {
        this.#buf = chunk;
        this.emit("readable");
      }
    }
    const stdout = new InlineOut();
    const stdin = new InlineIn();
    const readTerminal = async (): Promise<string> => {
      await new Promise<void>((resolve) => terminal.write("", resolve));
      const buf = terminal.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i += 1) {
        lines.push(buf.getLine(i)?.translateToString(true) ?? "");
      }
      return lines.join("\n");
    };
    const queue = createTuiTurnQueue();
    const harness = createHarnessController(queue, { steerable: () => true });
    const inst = inkRender(
      <ChatApp
        controller={harness.controller}
        initialStatus={READY_STATUS}
        columns={100}
        rows={30}
        fullscreen={false}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stderr: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    try {
      await tick(60);
      stdin.send("inline prompt one");
      await tick(30);
      stdin.send("\r");
      await vi.waitFor(() => expect(harness.submitted).toEqual(["inline prompt one"]));
      harness.handlers()?.onStreamDelta("Inline working.");
      await tick(40);
      stdin.send("inline queued two");
      await tick(30);
      stdin.send("\r");
      await vi.waitFor(() => expect(queue.size()).toBe(1));
      stdin.send("inline steer note");
      await tick(30);
      stdin.send("\x13");
      await vi.waitFor(async () => expect(await readTerminal()).toContain("inline steer note"));
      harness.deliverSteers();
      await tick(40);
      harness.settleTurn(" Inline answer one.");
      await vi.waitFor(() =>
        expect(harness.submitted).toEqual(["inline prompt one", "inline queued two"]),
      );
      await tick(40);
      harness.settleTurn("Inline answer two.");
      await tick(100);

      const out = await readTerminal();
      const u1 = out.indexOf("inline prompt one");
      const a1 = out.indexOf("Inline answer one.");
      const st = out.indexOf("inline steer note");
      const u2 = out.indexOf("inline queued two");
      const a2 = out.indexOf("Inline answer two.");
      expect(u1).toBeGreaterThanOrEqual(0);
      expect(a1).toBeGreaterThan(u1);
      expect(st).toBeGreaterThan(a1);
      expect(u2).toBeGreaterThan(st);
      expect(a2).toBeGreaterThan(u2);
      expect(out.match(/inline prompt one/gu) ?? []).toHaveLength(1);
      expect(out.match(/inline steer note/gu) ?? []).toHaveLength(1);
      expect(out.match(/inline queued two/gu) ?? []).toHaveLength(1);
    } finally {
      inst.unmount();
      inst.cleanup();
      terminal.dispose();
    }
  });

  it("reducer keeps permanent chronological order for waiting and deferred-steer turns and prunes stale steer receipts", () => {
    let state = initialTuiState({ ...READY_STATUS, busy: true });
    state = applyTuiEvent(state, { type: "localEcho", text: "Turn 1 prompt", echoId: "e1" });
    state = applyTuiEvent(state, { type: "streamDelta", text: "Turn 1 answer" });

    // Busy Enter queued echo + busy Ctrl+S steer echo with linked receipt while Turn 1 runs.
    state = applyTuiEvent(state, {
      type: "localEcho",
      text: "Queued Turn 2",
      echoId: "e2",
      delivery: "waiting",
    });
    state = applyTuiEvent(state, {
      type: "localEcho",
      text: "Steer Turn 3",
      echoId: "e3",
      delivery: "steering",
      steered: true,
    });
    state = applyTuiEvent(state, {
      type: "system",
      text: "Omega reads this after the step that runs now.",
      steerEchoId: "e3",
    });

    // While Turn 1 is active, partitionActiveTurnEchoes holds both busy echoes + steer receipt in `pending`.
    const duringTurn1 = partitionActiveTurnEchoes(state.messages, true);
    expect(duringTurn1.history.map((m) => m.text)).toEqual(["Turn 1 prompt"]);
    expect(duringTurn1.pending.map((m) => m.text)).toEqual([
      "Queued Turn 2",
      "Steer Turn 3",
      "Omega reads this after the step that runs now.",
    ]);

    // Turn 1 finishes streaming BEFORE reading e3 -> Turn 1 answer lands BEFORE both e2 and e3!
    state = applyTuiEvent(state, { type: "streamEnd" });
    expect(state.messages.map((m) => m.text)).toEqual([
      "Turn 1 prompt",
      "Turn 1 answer",
      "Queued Turn 2",
      "Steer Turn 3",
      "Omega reads this after the step that runs now.",
    ]);

    // Late steer e3 deferred to queue: stale registration receipt pruned, deferred notice linked.
    state = applyTuiEvent(state, { type: "updateLocalEcho", echoId: "e3", delivery: "waiting" });
    state = applyTuiEvent(state, {
      type: "message",
      message: {
        id: "defer-e3",
        role: "system",
        text: "The answer was done before Omega read this. It goes as a message of its own.",
        steerEchoId: "e3",
      },
    });
    expect(state.messages.some((m) => m.text.includes("Omega reads this"))).toBe(false);
    expect(state.messages.some((m) => m.text.includes("The answer was done before"))).toBe(true);

    // Turn 1 settles, Turn 2 drains -> Turn 2 answer lands between Turn 2 and Turn 3!
    state = applyTuiEvent(state, { type: "status", status: { busy: false, settledTurn: true } });
    state = applyTuiEvent(state, { type: "updateLocalEcho", echoId: "e2", delivery: "delivered" });
    state = applyTuiEvent(state, { type: "status", status: { busy: true } });
    state = applyTuiEvent(state, { type: "streamDelta", text: "Turn 2 answer" });
    state = applyTuiEvent(state, { type: "streamEnd" });

    // Turn 3 drains -> deferred notice pruned cleanly; Turn 3 answer lands at end.
    state = applyTuiEvent(state, { type: "updateLocalEcho", echoId: "e3", delivery: "delivered" });
    state = applyTuiEvent(state, { type: "streamDelta", text: "Turn 3 answer" });
    state = applyTuiEvent(state, { type: "streamEnd" });

    expect(state.messages.map((m) => `${m.role}:${m.text}`)).toEqual([
      "user:Turn 1 prompt",
      "assistant:Turn 1 answer",
      "user:Queued Turn 2",
      "assistant:Turn 2 answer",
      "user:Steer Turn 3",
      "assistant:Turn 3 answer",
    ]);
    // Every assistant turn gets its own `✦ Omega` speaker header.
    const begins = omegaBegins(state.messages, () => true);
    expect([...begins].map((m) => m.text)).toEqual([
      "Turn 1 answer",
      "Turn 2 answer",
      "Turn 3 answer",
    ]);
  });
});
