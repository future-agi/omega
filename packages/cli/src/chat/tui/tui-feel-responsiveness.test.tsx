import { Box, useInput } from "ink";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { promptTokensFromUsage } from "../request-size.js";
import { ChatApp } from "./App.js";
import { contextOnScreen, contextPart } from "./bottom-rows.js";
import {
  ChatSelection,
  cleanCopiedSelection,
  type MarkedChat,
  stripDecorativeGutter,
} from "./chat-selection.js";
import {
  applySelectionToLineRuns,
  composerLineRange,
  composerLineRuns,
  composerWordRange,
} from "./components/Composer.js";
import { MessageLine } from "./components/MessageLine.js";
import { shimmerTextSpans } from "./components/WorkingIndicator.js";
import { createContextLedger } from "./context-ledger.js";
import { boxHasKeys, mayHandOnNow, streamActivity } from "./keys-at-once.js";
import { ACTIVITY_SPINNER_MS } from "./live-activity.js";
import { activeMotionSubscriberCount, activeMotionTimerCount, subscribeMotion } from "./motion.js";
import {
  barColumn,
  insideMargins,
  pageHasRightSide,
  pageHasWideOverlay,
  surfaceEdge,
  surfaceWidth,
  WIDE_PAGE_COLUMNS,
  wordMargins,
} from "./page.js";
import { resolveTuiSlash } from "./slash.js";
import {
  createStreamEventBatcher,
  isTypingActive,
  noteTypingActivity,
  resetTypingActivity,
} from "./stream-event-batcher.js";
import { createTerminalInputGuard } from "./terminal-input-guard.js";
import { defaultTuiTheme, rolesOf } from "./theme.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";
import { useTerminalInputGuard } from "./use-terminal-input-guard.js";
import { rowsForPace, usualRows, WheelRows } from "./wheel-step.js";
import { workAddress, WorkFlow, WorkFlowState, type WorkFlowSource } from "./work-flow-state.js";

describe("Lane 05 — Part 1: silky-smooth typing while Omega is working", () => {
  afterEach(() => {
    resetTypingActivity();
  });

  it("treats ?1003h mouse motion, 5-digit SGR wheel reports, and normal typing as immediately passable during active streaming", () => {
    vi.useFakeTimers();
    const releaseBox = boxHasKeys();
    try {
      // Advance past AROUND_A_QUESTION_MS and stream continuously across > STOOD_STILL_MS
      vi.advanceTimersByTime(1_500);
      for (let i = 0; i < 8; i += 1) {
        streamActivity();
        vi.advanceTimersByTime(100);
      }
      // Establish recent turn heartbeat then verify harmless reads pass immediately
      mayHandOnNow("a");
      vi.advanceTimersByTime(50);
      streamActivity();
      expect(mayHandOnNow("hello")).toBe(true);
      expect(mayHandOnNow("\u001b[<35;120;42M")).toBe(true);
      expect(mayHandOnNow("\u001b[<64;10000;42M")).toBe(true);
    } finally {
      releaseBox();
      vi.useRealTimers();
    }
  });

  it("yields stream batching slightly during active typing and resumes 16ms cadence immediately after", () => {
    vi.useFakeTimers();
    try {
      const flushed: string[] = [];
      const batcher = createStreamEventBatcher({
        delta: (chunk) => flushed.push(chunk),
        thinking: () => {},
        statusLabel: () => {},
      });

      // Idle (not typing): flushes at 16ms
      batcher.delta("hello");
      vi.advanceTimersByTime(16);
      expect(flushed).toEqual(["hello"]);

      // Active typing: yields stream batching from 16ms -> 48ms so Composer keystrokes paint first
      noteTypingActivity();
      expect(isTypingActive()).toBe(true);
      batcher.delta(" world");
      vi.advanceTimersByTime(20);
      expect(flushed).toEqual(["hello"]);
      vi.advanceTimersByTime(32);
      expect(flushed).toEqual(["hello", " world"]);

      // Once typing pauses (> 120ms), returns to crisp 16ms cadence
      vi.advanceTimersByTime(150);
      expect(isTypingActive()).toBe(false);
      batcher.delta("!");
      vi.advanceTimersByTime(16);
      expect(flushed).toEqual(["hello", " world", "!"]);
      batcher.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers 36 rapid typed characters in exact order with zero drops while Omega streams actively", async () => {
    let handlers: TuiEventHandlers | undefined;
    const controller: ChatTuiController = {
      start: async (h) => {
        handlers = h;
      },
      submit: () => {},
      stop: () => {},
      interrupt: () => {},
      resolveApproval: () => {},
    };
    const view = render(
      <ChatApp
        controller={controller}
        initialStatus={{
          model: "test-model",
          sandbox: true,
          turn: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          costPriced: false,
          bgTasks: 0,
          busy: false,
          statusLabel: "Ready",
        }}
        columns={120}
        rows={36}
        fullscreen
      />,
    );
    try {
      await vi.waitFor(() => expect(handlers).toBeDefined());
      handlers!.onStatus({ busy: true, statusLabel: "Thinking" });

      const typed = "the quick brown fox jumps over omega";
      for (let i = 0; i < typed.length; i += 1) {
        handlers!.onStreamDelta(`token_${i} `);
        if (i % 6 === 0) {
          handlers!.onTool({
            id: `tool-${i}`,
            name: "read_file",
            state: "running",
            summary: `src/file_${i}.ts`,
          });
        }
        view.stdin.write(typed[i]!);
        await new Promise((r) => setTimeout(r, 4));
      }

      await vi.waitFor(
        () => {
          const frame = view.lastFrame() ?? "";
          expect(frame).toContain(typed);
        },
        { timeout: 5_000 },
      );
      expect(view.lastFrame() ?? "").toContain(typed);
    } finally {
      view.unmount();
    }
  }, 15_000);
});

describe("Lane 05 — Part 2: fast, buttery-smooth scrolling", () => {
  it("uses snappy 3-row baseline on macOS terminals and smoothly ramps 1x..4x up to 12 rows/report on hard flicks", () => {
    expect(usualRows({ TERM_PROGRAM: "iTerm.app" }, "darwin", () => false)).toBe(3);
    expect(usualRows({ TERM_PROGRAM: "Apple_Terminal" }, "darwin", () => false)).toBe(3);
    expect(usualRows({ TERM_PROGRAM: "ghostty" }, "darwin", () => false)).toBe(3);
    expect(usualRows({ TMUX: "/tmp/tmux" }, "darwin", () => false)).toBe(3);

    expect(rowsForPace(0)).toBe(1);
    expect(rowsForPace(90)).toBe(1);
    expect(rowsForPace(170)).toBeCloseTo(2);
    expect(rowsForPace(250)).toBeCloseTo(3);
    expect(rowsForPace(330)).toBe(4);
    expect(rowsForPace(1000)).toBe(4);
  });

  it("coalesces burst wheel reports per 16ms frame, clamps to half-viewport, and ignores event-loop stalls", () => {
    vi.useFakeTimers();
    try {
      let now = 1_000;
      const moves: number[] = [];
      const wheel = new WheelRows(
        (delta) => moves.push(delta),
        () => 40,
        () => now,
      );

      for (let i = 0; i < 12; i += 1) wheel.add(3, true);
      now += 16;
      vi.advanceTimersByTime(16);
      expect(moves.length).toBeLessThanOrEqual(2);
      for (const m of moves) expect(Math.abs(m)).toBeLessThanOrEqual(20);

      moves.length = 0;
      now += 400;
      vi.advanceTimersByTime(400);
      for (let i = 0; i < 4; i += 1) wheel.add(3, true);
      now += 16;
      vi.advanceTimersByTime(16);
      expect(moves.reduce((a, b) => a + b, 0)).toBe(12);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Lane 05 — Part 3: rock-solid text selection, gutter stripping, composer drag-select & /mouse", () => {
  it("strips code/card right-hand rails (▕) and prompt/star chrome (❯, ✦) when copying", () => {
    expect(stripDecorativeGutter("   ▕ const speed = 3;")).toBe("const speed = 3;");
    expect(stripDecorativeGutter("   ❯ fix the scroll bug")).toBe("fix the scroll bug");
    expect(stripDecorativeGutter("   ✦ Here is the snippet:")).toBe("Here is the snippet:");

    const cleaned = cleanCopiedSelection(
      [
        "   ❯ fix the scroll bug",
        "   ✦ Here is the snippet:",
        "   ▕ const speed = 3;",
        "   ▕ return speed * 4;",
      ].join("\n"),
    );
    expect(cleaned).not.toContain("▕");
    expect(cleaned).not.toContain("❯");
    expect(cleaned).not.toContain("✦");
    expect(cleaned).toContain("fix the scroll bug");
    expect(cleaned).toContain("const speed = 3;");
    expect(cleaned).toContain("return speed * 4;");
  });

  it("tolerates 1-cell mouse wobble on WorkFlowCard clicks and fires onPressLink press/release", () => {
    const opened: string[] = [];
    const pressed: Array<string | undefined> = [];
    const addr = workAddress(1);
    const rows = ["   ▸ Done · 2 steps"];
    const chat: MarkedChat = {
      pointAt: (row) => ({ id: "m1", row }),
      window: () => ({ top: 0, rows: rows.length }),
      drawn: () => ["m1"],
      textOf: () => rows.map((text) => [{ x: 0, text, goesOn: false }]),
      order: () => 0,
      between: () => ["m1"],
      scrollBy: () => false,
      hold: () => {},
      repaint: () => {},
      copy: () => ["Copied"],
      columns: () => 80,
      linkAt: () => ({ address: addr, from: 0, to: 25 }),
      open: (a) => {
        opened.push(a);
        return true;
      },
      onPressLink: (a) => pressed.push(a),
    };
    const sel = new ChatSelection(chat);

    sel.mouse({ kind: "press", button: "left", row: 1, col: 5 });
    expect(pressed).toEqual([addr]);
    sel.mouse({ kind: "drag", button: "left", row: 1, col: 6 });
    const res = sel.mouse({ kind: "release", button: "left", row: 1, col: 6 });
    expect(res).toBe("opened");
    expect(opened).toEqual([addr]);
    expect(pressed).toEqual([addr, undefined]);
  });

  it("computes exact composer word/line selection ranges and highlights runs without shifting columns", () => {
    const text = "alpha beta_two gamma\nsecond line here";
    expect(composerWordRange(text, 8)).toEqual({ from: 6, to: 14 });
    expect(text.slice(6, 14)).toBe("beta_two");
    expect(composerLineRange(text, 8)).toEqual({ from: 0, to: 20 });
    expect(composerLineRange(text, 25)).toEqual({ from: 21, to: text.length });

    const base = composerLineRuns("hello world", undefined);
    const highlighted = applySelectionToLineRuns(base.runs, 2, 8);
    expect(highlighted.map((r) => r.text).join("")).toBe("hello world");
    expect(
      highlighted
        .filter((r) => r.isSelected)
        .map((r) => r.text)
        .join(""),
    ).toBe("llo wo");
  });

  it("routes Ctrl+Shift+C (Kitty CSI-u & xterm modifyOtherKeys) directly to onCopy without arming exit", () => {
    let copied = 0;
    let armed = 0;
    const guard = createTerminalInputGuard({
      exitWindowMs: 2_000,
      onExit: () => {},
      onArmed: () => {
        armed += 1;
      },
      onCopy: () => {
        copied += 1;
        return true;
      },
    });
    expect(guard.filter("\u001b[67;6u")).toBeUndefined();
    expect(guard.filter("\u001b[99;6u")).toBeUndefined();
    expect(guard.filter("\u001b[27;6;67~")).toBeUndefined();
    expect(copied).toBe(3);
    expect(armed).toBe(0);
  });

  it("parses /mouse toggle, on, off, and status commands", () => {
    expect(resolveTuiSlash("/mouse")).toEqual({ kind: "mouse", mode: "toggle" });
    expect(resolveTuiSlash("/mouse off")).toEqual({ kind: "mouse", mode: "off" });
    expect(resolveTuiSlash("/mouse on")).toEqual({ kind: "mouse", mode: "on" });
    expect(resolveTuiSlash("/mouse status")).toEqual({ kind: "mouse", mode: "status" });
  });
});

describe("Lane 05 — Part 4: crisp hover coalescing and 3-tier WorkFlowCard surface feedback", () => {
  it("consumes ?1003h motion returning quiet without firing onKey or waking painter", async () => {
    let quietCount = 0;
    let onKeyCount = 0;

    function Probe() {
      useInput(() => {});
      useTerminalInputGuard({
        exitWindowMs: 2_000,
        onExit: () => {},
        onKey: () => {
          onKeyCount += 1;
        },
        onMouse: () => {
          quietCount += 1;
          return "quiet";
        },
      });
      return null;
    }

    const view = render(<Probe />);
    try {
      await new Promise((r) => setTimeout(r, 25));
      for (let col = 1; col <= 25; col += 1) {
        view.stdin.write(`\u001b[<35;${col};10M`);
      }
      await vi.waitFor(() => expect(quietCount).toBe(25));
      expect(onKeyCount).toBe(0);
    } finally {
      view.unmount();
    }
  });

  it("exposes distinct surface / box / plate elevation roles and WorkFlowCard hover/press state", () => {
    const roles = rolesOf(defaultTuiTheme);
    expect(roles.surface).toBeDefined();
    expect(roles.box).toBeDefined();
    expect(roles.plate).toBeDefined();
    expect(roles.box).not.toBe(roles.surface);
    expect(roles.plate).not.toBe(roles.box);

    const wf = new WorkFlowState();
    const addr = workAddress(7);
    expect(wf.pressedNow).toBeUndefined();
    const beforeSign = wf.sign(addr);
    wf.press(addr);
    expect(wf.pressedNow).toBe(addr);
    expect(wf.sign(addr)).not.toBe(beforeSign);
    wf.press(undefined);
    expect(wf.pressedNow).toBeUndefined();
    wf.light(addr);

    const source: WorkFlowSource = {
      state: wf,
      everyMs: 1_000,
      factsNow: () => undefined,
      isResting: () => true,
      steps: () => [
        {
          seq: 1,
          n: 1,
          run: 7,
          at: 1_000,
          word: "read",
          what: "src/app.ts",
          state: "ok",
          right: [],
          tail: [],
          tool: "file_read",
        },
        {
          seq: 2,
          n: 2,
          run: 7,
          at: 1_500,
          word: "ran",
          what: "npm test",
          state: "ok",
          right: ["14 pass"],
          tail: [],
          tool: "shell",
        },
      ],
      output: () => undefined,
      printed: () => [],
      agents: () => undefined,
      team: () => undefined,
    };

    const view = render(
      <WorkFlow.Provider value={source}>
        <Box width={120}>
          <MessageLine
            theme={defaultTuiTheme}
            columns={120}
            fullscreen
            message={{
              id: "run-closed-7",
              role: "system",
              text: "✓ Read 1 file in 1s",
              work: { run: 7, since: 1_000, until: 2_000, ms: 1_000, reads: 1, commands: 1 },
            }}
          />
        </Box>
      </WorkFlow.Provider>,
    );
    try {
      expect(view.lastFrame() ?? "").toContain("click to open");
    } finally {
      view.unmount();
    }
  });
});

describe("Lane 05 — Part 5: broad / ultra-wide terminal viewports (220x50, 240x55, 260x60)", () => {
  afterEach(() => {
    pageHasRightSide(false);
    pageHasWideOverlay(false);
  });

  it("centers a balanced 128-col canvas symmetrically across 220, 240, and 260 cols with clean scrollbar placement", () => {
    expect(WIDE_PAGE_COLUMNS).toBe(128);
    for (const cols of [220, 240, 260]) {
      const edge = surfaceEdge(cols);
      const width = surfaceWidth(cols);
      const { paddingLeft, paddingRight } = wordMargins(cols);
      expect(width).toBe(128);
      expect(edge).toBe(Math.min(Math.floor((cols - 128) / 2), cols - 52 - 128));
      expect(paddingLeft + insideMargins(cols) + paddingRight).toBe(cols);
      expect(barColumn(cols)).toBe(edge + width + 1);
    }

    pageHasWideOverlay(true);
    expect([surfaceEdge(240), surfaceWidth(240)]).toEqual([30, 180]);
    expect([surfaceEdge(260), surfaceWidth(260)]).toEqual([40, 180]);
    pageHasWideOverlay(false);

    pageHasRightSide(true);
    expect([surfaceEdge(240), surfaceWidth(240)]).toEqual([30, 128]);
    expect([surfaceEdge(260), surfaceWidth(260)]).toEqual([40, 128]);
  });
});

describe("Lane 05 — Part 6: fluid 100ms (10 fps) shared animation clock & TrueColor light-sweep shimmer", () => {
  it("drives multiple active animations from 1 shared timer and keeps 0 timers when idle", () => {
    vi.useFakeTimers();
    try {
      expect(ACTIVITY_SPINNER_MS).toBe(100);
      expect(activeMotionTimerCount()).toBe(0);
      expect(activeMotionSubscriberCount()).toBe(0);

      let fastTicks = 0;
      let slowTicks = 0;
      const u1 = subscribeMotion({
        level: "full",
        baseMs: 100,
        onTick: () => {
          fastTicks += 1;
        },
      });
      const u2 = subscribeMotion({
        level: "full",
        baseMs: 100,
        onTick: () => {
          fastTicks += 1;
        },
      });
      const u3 = subscribeMotion({
        level: "full",
        baseMs: 1_000,
        onTick: () => {
          slowTicks += 1;
        },
      });

      expect(activeMotionSubscriberCount()).toBe(3);
      expect(activeMotionTimerCount()).toBe(1);

      vi.advanceTimersByTime(1_000);
      expect(fastTicks).toBeGreaterThanOrEqual(20);
      expect(slowTicks).toBe(1);

      u1();
      u2();
      expect(activeMotionTimerCount()).toBe(1);
      u3();
      expect(activeMotionSubscriberCount()).toBe(0);
      expect(activeMotionTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("produces smooth TrueColor cosine shimmer spans that sweep across frames and fall back cleanly on non-hex colors", () => {
    const f8 = shimmerTextSpans("Thinking through architecture", 8, "#a3a8b8", "#e8eaf0");
    const f14 = shimmerTextSpans("Thinking through architecture", 14, "#a3a8b8", "#e8eaf0");
    expect(f8).toBeDefined();
    expect(f14).toBeDefined();
    expect(f8!.map((s) => s.text).join("")).toBe("Thinking through architecture");
    expect(f8!.length).toBeGreaterThan(3);
    expect(f8).not.toEqual(f14);

    expect(shimmerTextSpans("Thinking", 2, "cyan", "white")).toBeUndefined();
    expect(shimmerTextSpans("", 2, "#a3a8b8", "#e8eaf0")).toBeUndefined();
  });
});

describe("Lane 05 — Part 7: live context-length % left tracking (never stuck at 99% left)", () => {
  it("computes true prompt tokens across exclusive (Anthropic), inclusive (OpenAI/Bedrock), cache-only, and total-output providers", () => {
    expect(
      promptTokensFromUsage({
        inputTokens: 1_500,
        cacheReadInputTokens: 48_000,
        cacheWriteInputTokens: 2_500,
      }),
    ).toBe(52_000);

    expect(
      promptTokensFromUsage({
        inputTokens: 52_000,
        cacheReadInputTokens: 48_000,
      }),
    ).toBe(52_000);

    expect(
      promptTokensFromUsage({
        cacheReadInputTokens: 32_000,
        cacheWriteInputTokens: 4_000,
      }),
    ).toBe(36_000);

    expect(
      promptTokensFromUsage({
        totalTokens: 60_000,
        outputTokens: 4_000,
      }),
    ).toBe(56_000);
  });

  it("updates bottom-row % left immediately mid-turn from provider prompt tokens and resets cleanly after /compact", () => {
    const ledger = createContextLedger();
    ledger.setModel("claude-sonnet-4-6");
    ledger.setCharCounts({ system: 800, pins: 0, history: 400, toolSchemas: 2_000 });

    // Mid-turn before first reconcile: provider reports 48,000 prompt tokens on a 200,000-token model
    ledger.reportTurnPromptTokens(48_000);
    const snapMidTurn = ledger.snapshot();
    expect(snapMidTurn.used).toBe(48_000);
    expect(snapMidTurn.composition.request?.isCounted).toBe(true);

    const ctxMid = contextOnScreen({
      contextUsed: snapMidTurn.used,
      contextMax: snapMidTurn.max,
      contextSegments: snapMidTurn.composition,
    });
    expect(ctxMid).toBeDefined();
    expect(ctxMid!.short).toBe("76% left");
    expect(ctxMid!.words).toBe("76% of context left");
    expect(ctxMid!.short).not.toContain("99%");
    expect(
      contextPart(ctxMid!, false)
        .forms.map(([w]) => w)
        .join(" "),
    ).toContain("76% left");

    // Turn 2 grows to 110,000 provider-reported prompt tokens -> immediately shows 45% left
    ledger.setCharCounts({ system: 800, pins: 0, history: 400_000, toolSchemas: 2_000 });
    ledger.reportTurnPromptTokens(110_000);
    ledger.reconcile(110_000, 1);
    const snapTurn2 = ledger.snapshot();
    const ctxTurn2 = contextOnScreen({
      contextUsed: snapTurn2.used,
      contextMax: snapTurn2.max,
      contextSegments: snapTurn2.composition,
    });
    expect(ctxTurn2!.short).toBe("45% left");
    expect(ctxTurn2!.words).toBe("45% of context left");

    // After /compact: history shrinks + invalidateReportedPromptTokens drops used cleanly back down
    ledger.setCharCounts({ system: 800, pins: 0, history: 4_000, toolSchemas: 2_000 });
    ledger.invalidateReportedPromptTokens();
    const snapCompacted = ledger.snapshot();
    expect(snapCompacted.used).toBeLessThan(10_000);
  });
});
