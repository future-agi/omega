/**
 * Resizing the terminal with the inline chat open redraws the chat's own live region and nothing else: the shell
 * history above it stays in the scrollback (no ESC[3J), and the screen ends with one current frame, with no row of
 * an earlier size left over. Driven through a real terminal buffer that re-wraps lines, as tmux and most terminals do, and
 * through one that cuts them, as xterm, PuTTY and mosh do.
 *
 * Ink paints no live region when it believes it runs in CI (`is-in-ci`, read once at import): pinned off first.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const savedEnv = vi.hoisted(() => {
  const saved: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries({
    CI: "false",
    CONTINUOUS_INTEGRATION: "false",
    XTERM_VERSION: undefined,
    TMUX: undefined,
    STY: undefined,
    VTE_VERSION: undefined,
    WT_SESSION: undefined,
    KONSOLE_VERSION: undefined,
    TERM: "xterm-256color",
    TERM_PROGRAM: "vscode", // the terminal buffer used here is VS Code's
  })) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return saved;
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

import { noteTerminalReply, render as inkRender } from "ink";
import { Terminal } from "@xterm/headless";
import { ChatApp } from "./App.js";
import {
  ATTRIBUTES_QUERY,
  bannerNeedsReprint,
  shouldAskTerminalAttributes,
  terminalOnResize,
} from "./terminal-rewrap.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
} from "./types.js";

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

class TerminalStdout extends EventEmitter {
  readonly isTTY = true;
  written = "";
  constructor(
    public columns: number,
    public rows: number,
    private readonly terminal: Terminal,
    private readonly cursorOnItsCharacter = false,
  ) {
    super();
  }
  write = (chunk: string): boolean => {
    this.written += chunk;
    this.terminal.write(chunk);
    return true;
  };
  resizeTo(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    const { cursorX, cursorY } = this.terminal.buffer.active;
    const line = this.cursorOnItsCharacter ? this.terminal.registerMarker(0) : undefined;
    this.terminal.resize(columns, rows);
    if (line !== undefined) {
      // xterm.js moves its cursor when it re-wraps the rows below. tmux and most terminals do not.
      const row = line.line < 0 ? cursorY : line.line - this.terminal.buffer.active.baseY;
      this.terminal.write(`\u001b[${row + 1};${(cursorX % columns) + 1}H`);
    }
    this.emit("resize");
  }
}

class KeyStdin extends EventEmitter {
  readonly isTTY = true;
  private readonly chunks: string[] = [];
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    return this.chunks.shift() ?? null;
  }
  type(chunk: string): void {
    this.chunks.push(chunk);
    this.emit("readable");
    this.emit("data", chunk);
  }
}

const STATUS: TuiStatus = {
  model: "sim-model",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const CARD: TuiApprovalRequest = {
  id: "a1",
  command: "npm test",
  tool: "shell",
  risk: "low",
  factor: "runs a command",
} as TuiApprovalRequest;
const pause = (ms = 250): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function lines(terminal: Terminal, all: boolean): string[] {
  const buffer = terminal.buffer.active;
  const out: string[] = [];
  for (let y = all ? 0 : buffer.baseY; y < buffer.baseY + terminal.rows; y += 1)
    out.push(buffer.getLine(y)?.translateToString(true) ?? "");
  return out;
}
const count = (text: string, pattern: RegExp): number => (text.match(pattern) ?? []).length;

const mounted: { unmount: () => void }[] = [];
afterEach(() => {
  for (const app of mounted.splice(0)) app.unmount();
});

/** The terminal buffer; with `cuts`, one that cuts its lines on a resize (xterm.js does that for an old ConPTY). */
function terminalBuffer(columns: number, rows: number, cuts: boolean): Terminal {
  return new Terminal({
    cols: columns,
    rows,
    scrollback: 2_000,
    convertEol: true,
    allowProposedApi: true,
    ...(cuts ? { windowsPty: { backend: "conpty", buildNumber: 19_041 } as const } : {}),
  });
}
/** `answers`: what the terminal says when it is asked what it is. By default it says nothing. */
async function chat(
  columns: number,
  rows: number,
  { home, cuts = false, answers }: { home?: string; cuts?: boolean; answers?: string } = {},
) {
  const terminal = terminalBuffer(columns, rows, cuts);
  for (let i = 1; i <= 40; i += 1) terminal.write(`SHELL-${String(i).padStart(2, "0")}\n`);
  const stdout = new TerminalStdout(columns, rows, terminal, answers === TMUX);
  const stdin = new KeyStdin();
  terminal.parser.registerCsiHandler({ prefix: ">", final: "c" }, () => {
    if (answers !== undefined) queueMicrotask(() => stdin.type(answers));
    return true;
  });
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(next) {
      handlers = next;
    },
    submit() {},
    interrupt() {},
    resolveApproval() {},
    stop() {},
  };
  const app = inkRender(
    createElement(ChatApp, {
      controller,
      initialStatus: STATUS,
      onboarding: false,
      ...(home !== undefined
        ? { workspaceRoot: home, env: { ...process.env, OMEGA_HOME: home } }
        : {}),
    }),
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
    },
  );
  mounted.push({
    unmount: () => {
      app.unmount();
      terminal.dispose();
    },
  });
  const screen = (): string => lines(terminal, false).join("\n");
  await vi.waitFor(() => expect(screen()).toContain("type a task, or /help"), { timeout: 5_000 });
  handlers!.onMessage({ id: "u1", role: "user", text: "ASKED-ONE" });
  handlers!.onMessage({ id: "m1", role: "assistant", text: "ANSWERED-ONE" });
  await vi.waitFor(() => expect(screen()).toContain("ANSWERED-ONE"), { timeout: 5_000 });
  /** The live region: everything on screen below the last answer, or the whole screen when the answer scrolled off. */
  const region = (): string => {
    const at = screen().lastIndexOf("ANSWERED-ONE");
    return (at < 0 ? screen() : screen().slice(at + "ANSWERED-ONE".length)).trim();
  };
  return {
    stdout,
    stdin,
    screen,
    region,
    handlers: () => handlers!,
    history: () => lines(terminal, true).join("\n"),
  };
}

/** The shell's 40 lines and the turn are each still there exactly once, and nothing erased the scrollback. */
function expectHistoryIntact(app: Awaited<ReturnType<typeof chat>>, at: string): void {
  const history = app.history();
  expect(app.stdout.written, `${at}: no ESC[3J`).not.toContain("\u001b[3J");
  expect(new Set(history.match(/SHELL-\d\d/gu)).size, `${at}: shell lines\n${history}`).toBe(40);
  expect(count(history, /ASKED-ONE/gu), `${at}: the user's row\n${history}`).toBe(1);
  expect(count(history, /ANSWERED-ONE/gu), `${at}: the answer\n${history}`).toBe(1);
}

describe("resizing the inline chat", () => {
  it.each([
    [80, 24, 40, 24],
    [100, 30, 60, 24],
    [90, 24, 40, 12],
    [110, 30, 52, 18],
  ])(
    "%ix%i to %ix%i leaves one input box, and one again after growing back",
    async (columns, rows, toColumns, toRows) => {
      const app = await chat(columns, rows);
      for (const [nextColumns, nextRows] of [
        [toColumns, toRows],
        [columns, rows],
      ] as const) {
        app.stdout.resizeTo(nextColumns, nextRows);
        await pause();
        const at = `${nextColumns}x${nextRows}`;
        expect(count(app.screen(), /› ▍?type a task/gu), `${at}: input rows\n${app.screen()}`).toBe(
          1,
        );
        expect(count(app.region(), /╭/gu), `${at}: box tops\n${app.screen()}`).toBe(1);
        expectHistoryIntact(app, at);
      }
    },
    30_000,
  );

  // The terminal's cursor is in the message box by default, so a narrower screen adds rows below it. `/ime off` leaves
  // it under the frame.
  it.each([true, false])(
    "keeps the last messages through many sizes (cursor in the message box: %s)",
    async (hardwareCursor) => {
      const home = mkdtempSync(path.join(tmpdir(), "omega-resize-"));
      writeFileSync(path.join(home, "tui-preferences.json"), JSON.stringify({ hardwareCursor }));
      try {
        const app = await chat(100, 30, { home });
        expect(app.stdout.written.includes("G\u001b[?25h"), "the cursor is shown").toBe(
          hardwareCursor,
        );
        app.stdin.type(
          "a draft that is long enough to take a second row once the window is narrow",
        );
        await pause();
        for (const [columns, rows] of [
          [60, 24],
          [40, 12],
          [64, 9],
          [33, 20],
          [120, 40],
          [100, 30],
        ] as const) {
          app.stdout.resizeTo(columns, rows);
          await pause(120);
          const at = `${columns}x${rows}`;
          expectHistoryIntact(app, at);
          expect(count(app.region(), /╭/gu), `${at}: box tops\n${app.screen()}`).toBe(1);
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("starts a new screen for a banner printed too narrow, without dropping the shell's rows", async () => {
    const app = await chat(40, 24);
    app.stdout.resizeTo(100, 30);
    await pause();
    const history = app.history();
    expect(app.stdout.written).not.toContain("\u001b[3J");
    expect(new Set(history.match(/SHELL-\d\d/gu)).size, history).toBe(40);
    expect(count(app.screen(), /› ▍?type a task/gu), app.screen()).toBe(1);
    expect(app.screen(), app.screen()).toContain("plans · runs tools · remembers"); // the full banner
    expect(count(app.screen(), /ANSWERED-ONE/gu), app.screen()).toBe(1);
  }, 30_000);

  it("keeps the scrollback and one card when a tall approval card is open", async () => {
    const app = await chat(80, 24);
    app.handlers().onApproval(CARD);
    await vi.waitFor(() => expect(app.screen()).toContain("npm test"), { timeout: 5_000 });
    for (const [columns, rows] of [
      [30, 10],
      [200, 60],
      [80, 24],
    ] as const) {
      app.stdout.resizeTo(columns, rows);
      await pause();
      expectHistoryIntact(app, `${columns}x${rows}`);
    }
    expect(count(app.screen(), /╔/gu), app.screen()).toBe(1);
    expect(count(app.screen(), /║ from/gu), app.screen()).toBeLessThanOrEqual(1);
    expect(
      app
        .screen()
        .split("\n")
        .filter((row) => /^║(?!.*║\s*$)/u.test(row)),
      app.screen(),
    ).toEqual([]);
  }, 30_000);

  it("keeps the scrollback and one palette when the slash menu is open", async () => {
    const app = await chat(80, 24);
    for (const key of ["/", "m", "o"]) {
      app.stdin.type(key);
      await pause(40);
    }
    await vi.waitFor(() => expect(app.screen()).toContain("/model"), { timeout: 5_000 });
    await pause();
    const before = app.region();
    for (const [columns, rows] of [
      [30, 10],
      [200, 60],
      [80, 24],
    ] as const) {
      app.stdout.resizeTo(columns, rows);
      await pause();
      expectHistoryIntact(app, `${columns}x${rows}`);
    }
    expect(app.region().replaceAll("▍", "")).toBe(before.replaceAll("▍", ""));
  }, 30_000);
});

// What terminals answer to ATTRIBUTES_QUERY.
const XTERM = "\u001b[?64;1;2;6;9;15;16;17;18;21;22;28c\u001b[>41;390;0c";
const PUTTY = "\u001b[?6c\u001b[>0;136;0c";
const SCREEN = "\u001b[?1;2c\u001b[>83;40901;0c";
const MOSH = "\u001b[?62c\u001b[>1;10;0c";
const TMUX = "\u001b[?1;2;4c\u001b[>84;0;0c";
const XTERM_JS = "\u001b[?1;2c\u001b[>0;276;0c";

describe("resizing the inline chat in a terminal that nothing in the environment names", () => {
  const program = process.env.TERM_PROGRAM;
  beforeEach(() => {
    delete process.env.TERM_PROGRAM;
  });
  afterEach(() => {
    process.env.TERM_PROGRAM = program;
  });
  it("uses a buffer that cuts lines, and one that re-wraps them", async () => {
    const rowsAfterNarrowing = async (cuts: boolean): Promise<number> => {
      const terminal = terminalBuffer(80, 10, cuts);
      await new Promise<void>((resolve) => terminal.write(`${"a".repeat(70)}\nb`, resolve));
      terminal.resize(40, 10);
      const rows = lines(terminal, true).filter((row) => row !== "").length;
      terminal.dispose();
      return rows;
    };
    expect(await rowsAfterNarrowing(true)).toBe(2);
    expect(await rowsAfterNarrowing(false)).toBe(3);
  });
  it.each([
    ["xterm", 80, 24, 40, 24, XTERM],
    ["xterm", 80, 24, 70, 24, XTERM],
    ["xterm", 110, 30, 52, 18, XTERM],
    ["PuTTY", 100, 30, 40, 30, PUTTY],
    ["mosh", 100, 30, 40, 30, MOSH],
  ])(
    "%s, which cuts lines, keeps the messages and one input box from %ix%i to %ix%i",
    async (_name, columns, rows, toColumns, toRows, answers) => {
      const app = await chat(columns, rows, { cuts: true, answers });
      expect(app.stdout.written).toContain(ATTRIBUTES_QUERY);
      app.stdout.resizeTo(toColumns, toRows);
      await pause();
      expectHistoryIntact(app, `${toColumns}x${toRows}`);
      // One input box, and the answer was not typed into it.
      expect(count(app.screen(), /› ▍?type a task/gu), app.screen()).toBe(1);
      expect(count(app.region(), /╭/gu), app.screen()).toBe(1);
    },
    30_000,
  );

  it("leaves one input box in xterm.js, which moves its cursor when it re-wraps lines", async () => {
    const app = await chat(80, 24, { answers: XTERM_JS });
    app.stdout.resizeTo(40, 24);
    await pause();
    expectHistoryIntact(app, "40x24");
    expect(count(app.region(), /╭/gu), app.screen()).toBe(1);
  }, 30_000);

  it("leaves no pieces of the box behind through many sizes when the terminal re-wraps lines", async () => {
    const app = await chat(120, 36, { answers: TMUX });
    for (const [columns, rows] of [
      [80, 24],
      [120, 36],
      [80, 24],
      [120, 36],
      [100, 36],
      [80, 36],
    ] as const) {
      app.stdout.resizeTo(columns, rows);
      await pause();
      const at = `${columns}x${rows}`;
      expect(count(app.screen(), /› ▍?type a task/gu), `${at}\n${app.screen()}`).toBe(1);
      expect(count(app.region(), /╭/gu), `${at}: box tops\n${app.screen()}`).toBe(1);
      expectHistoryIntact(app, at);
    }
  }, 30_000);
});

describe("the terminal rules a resize uses", () => {
  const TMUX_SOCKET = "/tmp/tmux-1/default,1,0";
  const XTERM_VERSION = "XTerm(390)";
  const STY = "1.pts-0";
  it.each([
    // Named by the environment: they re-wrap.
    [{ TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app" }, "rewraps"],
    [{ TERM: "xterm-256color", TERM_PROGRAM: "vscode" }, "rewraps"],
    [{ TERM: "xterm-256color", VTE_VERSION: "7600" }, "rewraps"],
    [{ TERM: "xterm-256color", WT_SESSION: "1" }, "rewraps"],
    [{ TERM: "xterm-256color", KONSOLE_VERSION: "230800" }, "rewraps"],
    [{ TERM: "xterm-kitty" }, "rewraps"],
    [{ TERM: "xterm-kitty", XTERM_VERSION }, "rewraps"],
    [{ TERM: "screen-256color", TMUX: TMUX_SOCKET }, "rewraps"],
    [{ TERM: "tmux-256color", TMUX: TMUX_SOCKET, STY }, "rewraps"],
    [{ TERM: "xterm-256color", TMUX: TMUX_SOCKET }, "rewraps"],
    // Known to cut, and GNU screen, where only the rows the chat drew are erased.
    [{ TERM: "xterm", XTERM_VERSION }, "cuts"],
    [{ TERM: "xterm", XTERM_VERSION, VTE_VERSION: "7600" }, "cuts"],
    [{ TERM: "linux" }, "cuts"],
    [{ TERM: "st-256color", VTE_VERSION: "7600" }, "cuts"],
    [{ TERM: "st-256color", TMUX: TMUX_SOCKET }, "cuts"],
    [{ TERM: "screen", STY, TERM_PROGRAM: "iTerm.app" }, "cuts"],
    // xterm, PuTTY and mosh over ssh, GNU screen or tmux over ssh, and variables another terminal or tmux left behind.
    [{ TERM: "screen" }, "unknown"],
    [{ TERM: "screen", TMUX: TMUX_SOCKET, STY }, "unknown"],
    [{ TERM: "xterm-256color" }, "unknown"],
    [{ TERM: "xterm" }, "unknown"],
    [{ TERM: "xterm-256color", KONSOLE_VERSION: "200400" }, "unknown"],
    [{ TERM: "xterm-256color", TMUX: TMUX_SOCKET, XTERM_VERSION }, "unknown"],
    [{ TERM: "xterm-256color", STY, TERM_PROGRAM: "iTerm.app" }, "unknown"],
    [{ TERM: "xterm-256color", STY, VTE_VERSION: "7600" }, "unknown"],
    [{}, "unknown"],
  ])("%j: %s", (env, expected) => {
    expect(terminalOnResize(env)).toBe(expected);
    // Only an unnamed terminal is asked, and one that says it reads no escape sequences is not.
    expect(shouldAskTerminalAttributes(env, true)).toBe(expected === "unknown" && "TERM" in env);
    expect(shouldAskTerminalAttributes(env, false)).toBe(false);
  });

  it.each([
    ["xterm", XTERM, "cuts"],
    ["PuTTY", PUTTY, "cuts"],
    ["GNU screen", SCREEN, "cuts"],
    ["mosh", MOSH, "cuts"],
    ["Ghostty", "\u001b[?62;22c\u001b[>1;10;0c", "rewraps"],
    ["tmux", TMUX, "rewraps"],
    ["xterm.js", XTERM_JS, "rewraps"],
    ["Alacritty", "\u001b[?6c\u001b[>0;1302;1c", "rewraps"],
    ["one that answers only the first query", "\u001b[?62c", "unknown"],
  ])(
    "goes by the answer of a terminal that the environment does not name: %s",
    (_name, reply, expected) => {
      try {
        for (const part of reply.split(/(?=\u001b)/u)) noteTerminalReply(part);
        expect(terminalOnResize({ TERM: "xterm-256color" })).toBe(expected);
        expect(terminalOnResize({ TERM: "xterm-kitty" })).toBe("rewraps");
        expect(terminalOnResize({ TERM: "linux" })).toBe("cuts");
      } finally {
        noteTerminalReply(undefined);
      }
      expect(terminalOnResize({ TERM: "xterm-256color" })).toBe("unknown");
    },
  );

  it("reprints the banner only when it was printed narrow or cut", () => {
    expect(bannerNeedsReprint({ printed: 40, previous: 40, next: 100 }, true)).toBe(true);
    expect(bannerNeedsReprint({ printed: 100, previous: 40, next: 100 }, false)).toBe(false);
    expect(bannerNeedsReprint({ printed: 100, previous: 40, next: 100 }, true)).toBe(true);
    expect(bannerNeedsReprint({ printed: 40, previous: 40, next: 60 }, false)).toBe(false);
  });
});
