import { CURSOR_AS_IT_WAS } from "./hardware-cursor.js";
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink paints nothing interactive when it believes it runs in CI (read once at import): pin it off first. */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

import { Box, Text, render as inkRender, renderToString, useStdout, type DOMElement } from "ink";
import { Terminal } from "@xterm/headless";
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { ChatApp } from "./App.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { ApprovalOverlay } from "./components/ApprovalOverlay.js";
import { TrustPrompt } from "./components/TrustPrompt.js";
import { QUESTION_NEW_MS, SAME_KEY_AGAIN_MS } from "./consent-gesture.js";
import { keyAlone } from "./prompt-ready.test-helper.js";
import { FIRST_REPEAT_MS } from "./held-key.js";
import { suspendTuiToShell } from "./suspend-to-shell.js";
import { defaultTuiTheme } from "./theme.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus,
} from "./types.js";

/**
 * What a full-screen frame costs, counted in frames and bytes, never in wall time. A frame used to clear the
 * terminal and write every cell again, and once it cost more than its slot every commit painted one, so each
 * step of a running tool waited for a whole frame: on a busy machine one search took minutes at 250x60.
 */
const ESC = String.fromCharCode(27);
const FRAME_START = `${ESC}[?2026h`;
const FRAME_END = `${ESC}[?2026l`;
const CLEAR = `${ESC}[2J`;
const CLEAR_SCROLLBACK = `${ESC}[3J`;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

class ScreenStdout extends EventEmitter {
  readonly isTTY = true;
  readonly terminal: Terminal;
  written = "";
  onWrite: (chunk: string) => void = () => {};
  /** What the terminal has not taken yet. */
  writableLength = 0;
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
    this.terminal = new Terminal({
      cols: columns,
      rows,
      scrollback: 1000,
      allowProposedApi: true,
      convertEol: true,
    });
    this.terminal.write(`${ESC}[?1049h${ESC}[H`);
    cleanups.push(() => this.terminal.dispose());
  }
  write = (chunk: string): boolean => {
    this.written += chunk;
    this.terminal.write(chunk);
    this.onWrite(chunk);
    return true;
  };
  resizeTo(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.terminal.resize(columns, rows);
    this.emit("resize");
  }
  /** What Node does when the signal for a resize arrives. */
  _refreshSize(): void {
    const { cols, rows } = this.terminal;
    if (cols !== this.columns || rows !== this.rows) this.resizeTo(cols, rows);
  }
  /** What was written since the last call. */
  take(): string {
    const { written } = this;
    this.written = "";
    return written;
  }
  /** The rows on screen, each with the colour and weight of its cells. */
  async screen(): Promise<string[]> {
    await new Promise<void>((resolve) => this.terminal.write("", resolve));
    return cellsOf(this.terminal);
  }
}
class QuietStdin extends EventEmitter {
  readonly isTTY = true;
  private pending: string | null = null;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    const chunk = this.pending;
    this.pending = null;
    return chunk;
  }
  type(chunk: string): void {
    this.pending = chunk;
    this.emit("readable");
  }
}

function cellsOf(terminal: Terminal): string[] {
  const buffer = terminal.buffer.active;
  return Array.from({ length: terminal.rows }, (_, y) => {
    const line = buffer.getLine(buffer.baseY + y);
    return Array.from({ length: terminal.cols }, (_, x) => {
      const cell = line?.getCell(x);
      return `${cell?.getChars() || " "}${cell?.getFgColor() ?? ""},${cell?.getBgColor() ?? ""},${cell?.isBold() ?? ""}`;
    }).join("|");
  });
}
/** The same tree drawn once, whole, on an empty terminal. */
async function drawnWhole(tree: ReactElement, columns: number, rows: number): Promise<string[]> {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, convertEol: true });
  await new Promise<void>((resolve) => terminal.write(renderToString(tree, { columns }), resolve));
  const cells = cellsOf(terminal);
  terminal.dispose();
  return cells;
}

function mount(
  tree: ReactElement,
  stdout: ScreenStdout,
  {
    stdin = new QuietStdin(),
    ...options
  }: { readonly maxFps?: number; readonly stdin?: QuietStdin } = {},
) {
  const instance = inkRender(tree, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stderr: stdout as unknown as NodeJS.WriteStream,
    exitOnCtrlC: false,
    patchConsole: false,
    ...options,
  });
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
  });
  return instance;
}

function Screen({ lines, rows }: { readonly lines: readonly string[]; readonly rows: number }) {
  return (
    <Box flexDirection="column" height={rows}>
      {lines.map((line, y) => (
        <Text
          key={y}
          bold={y % 7 === 0}
          wrap="truncate-end"
          {...(y % 3 === 0 ? { color: "green" } : {})}
        >
          {line}
        </Text>
      ))}
    </Box>
  );
}
const filled = (columns: number, rows: number): string[] =>
  Array.from({ length: rows }, (_, y) => `row ${y} `.padEnd(columns, "abcdefghij"));

/** A clock that stands still: no rest after a slow frame and no ten-second repaint, however busy the machine. */
const holdClock = (): void => {
  vi.spyOn(performance, "now").mockReturnValue(1_000);
};
const patient = { timeout: 20_000 };

describe("full-screen frames", () => {
  it("writes only the rows that changed, and nothing for an unchanged frame", async () => {
    holdClock();
    const [columns, rows] = [250, 60];
    const stdout = new ScreenStdout(columns, rows);
    const lines = filled(columns, rows);
    const instance = mount(<Screen lines={lines} rows={rows} />, stdout, { maxFps: 0 });
    instance.rerender(<Screen lines={[...lines]} rows={rows} />);
    stdout.take();
    for (let step = 0; step < 20; step += 1) {
      lines[57] = `working ${step}`;
      for (let commit = 0; commit < 4; commit += 1)
        instance.rerender(<Screen lines={[...lines]} rows={rows} />);
      expect(stdout.written.includes(`working ${step}`)).toBe(true);
    }
    const written = stdout.take();
    expect(written.split(FRAME_START).length - 1).toBe(20);
    expect(written.includes(CLEAR) || written.includes(CLEAR_SCROLLBACK)).toBe(false);
    // Twenty short rows, not twenty screens of 15,000 cells.
    expect(written.length).toBeLessThan(20 * 200);
    expect(await stdout.screen()).toEqual(
      await drawnWhole(<Screen lines={lines} rows={rows} />, columns, rows),
    );
  }, 60_000);

  it("shows what a whole repaint would show, whatever changes, after a resize and after outside output", async () => {
    holdClock();
    let writeAround: (data: string) => void = () => {};
    const Probe = ({ children }: { readonly children: ReactElement }) => {
      writeAround = useStdout().write;
      return children;
    };
    let [columns, rows] = [60, 20];
    const stdout = new ScreenStdout(columns, rows);
    const lines = filled(columns, rows);
    const tree = () => (
      <Probe>
        <Screen lines={[...lines]} rows={rows} />
      </Probe>
    );
    const instance = mount(tree(), stdout, { maxFps: 0 });
    // A fixed sequence of edits: short and long rows, wide glyphs, blank rows, several rows at once.
    let seed = 7;
    const pick = (below: number): number => (seed = (seed * 48271) % 2147483647) % below;
    const texts = ["", "短い行 wide", "x".repeat(200), "a b c", "👩‍💻 done", "tail   "];
    for (let step = 0; step < 60; step += 1) {
      for (let edit = 0; edit <= pick(4); edit += 1)
        lines[pick(rows)] = `${texts[pick(texts.length)]} ${pick(100)}`;
      if (step === 20 || step === 40) {
        [columns, rows] = step === 20 ? [90, 30] : [40, 12];
        lines.splice(0, lines.length, ...filled(columns, rows));
        stdout.resizeTo(columns, rows);
      }
      instance.rerender(tree());
      if (step === 21 || step === 41) instance.rerender(tree());
      if (step === 30) {
        stdout.take();
        writeAround(`${ESC}[5;5Hstray output`);
        expect(stdout.take()).toContain(CLEAR);
      }
      if (step === 20 || step === 40) continue;
      expect(await stdout.screen(), `step ${step}`).toEqual(
        await drawnWhole(tree(), columns, rows),
      );
    }
  }, 60_000);

  it.each([
    ["tabs", `\t\tif err := save(key, value)\t${"word ".repeat(9)}LAST`],
    ["joined emoji", `${"👨‍👩‍👧 ❤️ 👍🏽 👩🏽‍💻 ".repeat(5)}LAST`],
    ["vowel signs", `${"नमस्ते दुनिया यह लंबी पंक्ति है ".repeat(2)}LAST`],
    ["zero-width characters", `${"a\u200bb\u00adc\u2060d ".repeat(14)}LAST`],
    ["wide characters", `${"短い行と長い行".repeat(5)}LAST`],
    ["control characters", `one\rtwo\bthree\u000bfour\u000cfive\u0007 ${"word ".repeat(9)}LAST`],
  ])("keeps every row in place and shows a whole line with %s", async (_, line) => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const [columns, rows] = [60, 14];
    const stdout = new ScreenStdout(columns, rows);
    const tree = (step: number) => (
      <Box flexDirection="column" height={rows}>
        <Text>first {step}</Text>
        <Box borderStyle="round" flexDirection="column">
          <Text>{line}</Text>
        </Box>
        <Box flexGrow={1} />
        <Text>last {step}</Text>
      </Box>
    );
    const instance = mount(tree(0), stdout, { maxFps: 0 });
    for (let step = 1; step < 6; step += 1) {
      now += step % 2 === 0 ? 11_000 : 10; // whole repaints and row updates in turn
      stdout.take();
      instance.rerender(tree(step));
      expect(stdout.written.includes(CLEAR)).toBe(step === 1 || step % 2 === 0);
      await stdout.screen();
      const shown = textOf(stdout).split("\n");
      expect(shown[0]).toBe(`first ${step}`);
      expect(shown[1]).toBe(`╭${"─".repeat(columns - 2)}╮`);
      expect(shown[rows - 1]).toBe(`last ${step}`);
      const bottom = shown.findIndex((row) => row.startsWith("╰"));
      const box = shown.slice(2, bottom);
      expect(box.every((row) => row.startsWith("│") && row.endsWith("│") && row.length > 2)).toBe(
        true,
      );
      expect(box.join("")).toContain("LAST");
    }
  });
  it.each([
    [40, 20],
    [60, 20],
    [30, 20],
    [40, 11],
  ])("lays the rows of the app over the first picture of a window that grows to %i by %i", async (columns, rows) => {
    const stdout = new ScreenStdout(40, 10);
    let pictures = 0;
    function Laid() {
      const [size, setSize] = useState([stdout.columns, stdout.rows] as const);
      const box = useRef<DOMElement | null>(null);
      useEffect(() => {
        const resized = (): void => setSize([stdout.columns, stdout.rows]);
        stdout.on("resize", resized);
        return () => void stdout.off("resize", resized);
      }, []);
      useLayoutEffect(() => {
        let root: DOMElement = box.current!;
        while (root.parentNode !== undefined) root = root.parentNode;
        (root as DOMElement & { onRows?: (output: string) => string }).onRows = (output) => {
          pictures += 1;
          return output.replace("row 1 ", "ROW 1 ");
        };
      }, []);
      return (
        <Box ref={box}>
          <Screen lines={filled(...(size as [number, number]))} rows={size[1]} />
        </Box>
      );
    }
    const { rerender } = mount(<Laid />, stdout);
    await stdout.screen();
    rerender(<Laid />);
    await new Promise((resolve) => setTimeout(resolve, 100));
    stdout.resizeTo(columns, rows);
    await vi.waitFor(async () => {
      await stdout.screen();
      expect(textOf(stdout)).toContain(`row ${rows - 1} `);
    }, patient);
    expect(textOf(stdout).split("\n")[1]).toMatch(/^ROW 1 /u);
    expect(pictures).toBeGreaterThan(0);
    // Nothing that waited comes behind it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await stdout.screen();
    const shown = textOf(stdout).split("\n");
    expect(shown.slice(0, rows).map((row) => row.slice(0, 5).toLowerCase())).toEqual(
      Array.from({ length: rows }, (_, y) => `row ${y} `.slice(0, 5)),
    );
    expect(stdout.written).not.toContain(CLEAR_SCROLLBACK);
  });

  it("cuts a row the terminal draws wider than measured, and moves no other row", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const [columns, rows] = [40, 8];
    const stdout = new ScreenStdout(columns, rows);
    // Some terminals draw "ambiguous" characters, such as the ellipsis, in two cells.
    const wcwidth = (point: number): 0 | 1 | 2 => (point === 0x2026 ? 2 : 1);
    stdout.terminal.unicode.register({
      version: "ambiguous-wide",
      wcwidth,
      charProperties: (point) => wcwidth(point) << 1,
    });
    stdout.terminal.unicode.activeVersion = "ambiguous-wide";
    const lines = filled(columns, rows);
    lines[3] = "wide ".padEnd(columns, "…");
    const instance = mount(<Screen lines={lines} rows={rows} />, stdout, { maxFps: 0 });
    for (let step = 1; step < 6; step += 1) {
      now += step % 2 === 0 ? 11_000 : 10;
      lines[5] = `changed ${step}`;
      instance.rerender(<Screen lines={[...lines]} rows={rows} />);
      await stdout.screen();
      const shown = textOf(stdout).split("\n");
      for (const y of [0, 1, 2, 4, 5, 6, 7]) expect(shown[y], `row ${y}`).toBe(lines[y]);
      expect(shown[3]?.startsWith("wide …")).toBe(true);
    }
  });
  it("draws nothing on the shell's screen when it is resumed after a stop", async () => {
    holdClock();
    const [columns, rows] = [40, 8];
    const stdout = new ScreenStdout(columns, rows);
    const tree = () => <Screen lines={filled(columns, rows)} rows={rows} />;
    mount(tree(), stdout, { maxFps: 0 }).rerender(tree()); // Ink owns the screen from the second frame on
    vi.spyOn(process, "kill").mockReturnValue(true); // the stop itself
    const onResume = vi.fn();
    suspendTuiToShell({
      canResume: () => true,
      stdout,
      isRawModeSupported: true,
      setRawMode: () => {},
      holdFrames: () => {},
      fullscreen: true,
      onResume,
    });
    stdout.terminal.write("$ echo shell work\r\nshell work\r\n$ fg");
    process.emit("SIGCONT");
    expect(onResume).toHaveBeenCalledOnce();
    // The chat is whole again on its own screen, and the shell's screen is as the person left it.
    expect(await stdout.screen()).toEqual(await drawnWhole(tree(), columns, rows));
    const { active, normal } = stdout.terminal.buffer;
    expect(active.type).toBe("alternate");
    const shell = Array.from({ length: rows }, (_, y) =>
      normal.getLine(y)?.translateToString(true),
    );
    expect(shell.filter(Boolean)).toEqual(["$ echo shell work", "shell work", "$ fg"]);
  });
  it.each([
    ["one frame", 0],
    ["two frames", 1],
  ])("after %s, holds the next one until the chat is back on its own screen", async (_, more) => {
    holdClock();
    const [columns, rows] = [40, 8];
    const stdout = new ScreenStdout(columns, rows);
    let holdFrames: (held: boolean) => void = () => {};
    let print: (text: string) => void = () => {};
    const Held = ({ lines }: { readonly lines: readonly string[] }) => {
      ({ holdFrames, write: print } = useStdout());
      return <Screen lines={lines} rows={rows} />;
    };
    const instance = mount(<Held lines={filled(columns, rows)} />, stdout, { maxFps: 0 });
    for (let frame = 0; frame < more; frame += 1)
      instance.rerender(<Held lines={filled(columns, rows).reverse()} />);
    vi.spyOn(process, "kill").mockReturnValue(true); // the stop itself
    suspendTuiToShell({
      canResume: () => true,
      stdout,
      isRawModeSupported: true,
      setRawMode: () => {},
      holdFrames,
      fullscreen: true,
      onResume: () => {},
    });
    stdout.terminal.write("$ echo shell work\r\nshell work\r\n$ fg");
    stdout.take();
    // After fg, Node runs the timers that are due before the listeners of SIGCONT: this is such a frame.
    const lines = ["the answer went on", ...filled(columns, rows).slice(1)];
    instance.rerender(<Held lines={lines} />);
    print("");
    expect(stdout.take()).toBe("");
    process.emit("SIGCONT");
    expect(await stdout.screen()).toEqual(
      await drawnWhole(<Screen lines={lines} rows={rows} />, columns, rows),
    );
    const { active, normal } = stdout.terminal.buffer;
    expect(active.type).toBe("alternate");
    const shell = Array.from({ length: rows }, (_, y) =>
      normal.getLine(y)?.translateToString(true),
    );
    expect(shell.filter(Boolean)).toEqual(["$ echo shell work", "shell work", "$ fg"]);
  });
  it.each([
    ["narrower", [[80, 34]]],
    ["narrower and lower", [[80, 24]]],
    ["narrower and higher", [[80, 44]]],
    ["wider and higher", [[150, 44]]],
    ["narrower step by step", [[110, 34], [100, 32], [90, 30], [80, 28]]],
    ["narrower and back", [[80, 24], [120, 34]]],
  ])("never shows an empty window while it gets %s", async (_, sizes) => {
    holdClock();
    const stdout = new ScreenStdout(120, 34);
    const tree = () => <Screen lines={filled(stdout.columns, stdout.rows)} rows={stdout.rows} />;
    const instance = mount(tree(), stdout, { maxFps: 0 });
    instance.rerender(tree());
    // The same writes on a second terminal, one by one: what a person can see is what stands there whenever no picture is open.
    const seen = new Terminal({ cols: 120, rows: 34, allowProposedApi: true, convertEol: true });
    cleanups.push(() => seen.dispose());
    const settled = (chunk: string) => new Promise<void>((resolve) => seen.write(chunk, resolve));
    const rowsSeen = () => Array.from({ length: seen.rows }, (_, y) => seen.buffer.active.getLine(seen.buffer.active.baseY + y)?.translateToString(true, 0, seen.cols).trim() ?? "");
    await settled(`${ESC}[?1049h${ESC}[H${stdout.take()}`);
    const least: number[] = [];
    for (const [columns, rows] of sizes) {
      const chunks: string[] = [];
      stdout.onWrite = (chunk) => chunks.push(chunk);
      seen.resize(columns!, rows!);
      stdout.resizeTo(columns!, rows!);
      instance.rerender(tree()); // the app has drawn itself for the new size
      let isOpen = false;
      for (const chunk of chunks) {
        await settled(chunk);
        isOpen = chunk.lastIndexOf(FRAME_START) > chunk.lastIndexOf(FRAME_END) || (isOpen && !chunk.includes(FRAME_END));
        if (!isOpen) least.push(rowsSeen().filter((row) => row !== "").length);
      }
      expect(isOpen).toBe(false);
      instance.rerender(tree());
      expect(await stdout.screen()).toEqual(await drawnWhole(tree(), columns!, rows!));
    }
    expect(least.length).toBeGreaterThanOrEqual(sizes.length);
    expect(Math.min(...least)).toBeGreaterThan(20);
  });
  it("leaves the event loop free when a frame is slow to draw", () => {
    // A clock this test owns: the terminal takes 300 ms per frame, and something commits every 100 ms.
    const [frameMs, commitEveryMs, runMs] = [300, 100, 30_000];
    let now = 1_000;
    let nextId = 1;
    const timers = new Map<number, { readonly at: number; readonly run: () => void }>();
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.stubGlobal("setTimeout", (run: () => void, ms = 0) => {
      timers.set(nextId, { at: now + ms, run });
      return nextId++;
    });
    vi.stubGlobal("clearTimeout", (id: number) => timers.delete(id));

    const rows = 10;
    const stdout = new ScreenStdout(40, rows);
    let frames = 0;
    stdout.onWrite = (chunk) => {
      if (!chunk.includes(FRAME_START)) return;
      frames += 1;
      now += frameMs;
    };
    const lines = filled(40, rows);
    const instance = mount(<Screen lines={lines} rows={rows} />, stdout);
    const end = now + runMs;
    let nextCommit = now;
    let commits = 0;
    frames = 0;
    while (now < end) {
      const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
      if (id !== undefined && timer !== undefined && timer.at <= nextCommit) {
        timers.delete(id);
        now = Math.max(now, timer.at);
        timer.run();
        continue;
      }
      now = Math.max(now, nextCommit);
      nextCommit = now + commitEveryMs;
      commits += 1;
      lines[3] = `commit ${commits}`;
      instance.rerender(<Screen lines={[...lines]} rows={rows} />);
    }
    expect(frames).toBeGreaterThan(10); // still animating
    expect((frames * frameMs) / runMs).toBeLessThan(0.35); // was 1: a frame for every commit
    expect(commits).toBeGreaterThan(150);
  });
});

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
const textOf = (stdout: ScreenStdout): string => {
  const buffer = stdout.terminal.buffer.active;
  return Array.from(
    { length: stdout.rows },
    (_, y) => buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? "",
  ).join("\n");
};

const APPROVAL: TuiApprovalRequest = {
  id: "a1",
  command: [
    "rm -rf internal/store && cat > store.go <<'EOF'",
    ...Array.from(
      { length: 4 },
      (_, i) =>
        `\tif err := store.Write(ctx, key${i}, value, options.WithTimeout(5)); err != nil { return END${i} }`,
    ),
    "EOF",
  ].join("\n"),
  risk: "high",
  factor: "filesystem write",
};
/** The chat at one size, ready for input, with its handlers. */
async function openChat(stdout: ScreenStdout, stdin: QuietStdin): Promise<TuiEventHandlers> {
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
  mount(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      fullscreen
      env={{ OMEGA_TUI_FULLSCREEN_MOUSE: "0" }}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    stdout,
    { stdin },
  );
  await vi.waitFor(() => expect(textOf(stdout)).toContain("Ask anything"), patient);
  return handlers!;
}
describe("full-screen chat", () => {
  it.each(["word by word", "in one piece"])("draws the first words of an answer that comes %s without the rest that follows a dear frame", async (how) => {
    const stdout = new ScreenStdout(90, 30);
    const handlers = await openChat(stdout, new QuietStdin());
    handlers.onStatus({ busy: true, statusLabel: "working" });
    const { write } = stdout;
    stdout.write = (chunk: string): boolean => {
      const end = performance.now() + (/Note\dstands/u.test(chunk) ? 60 : 0); // a rest of 180 ms follows
      while (performance.now() < end);
      return write(chunk);
    };
    const shown = async (word: string): Promise<number> => {
      const from = performance.now();
      while (!stdout.written.includes(word)) {
        if (performance.now() - from > 3_000) throw new Error(`${word} was never drawn`);
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      return performance.now() - from;
    };
    const waits: number[] = [];
    for (let answer = 1; answer <= 5; answer += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      handlers.onMessage({ id: `note-${answer}`, role: "system", text: `Note${answer}stands.` });
      await shown(`Note${answer}stands`);
      if (how === "word by word") for (const piece of ["Re", `ply${answer}begins`, " he"]) handlers.onStreamDelta(piece);
      else handlers.onMessage({ id: `a-final-${answer}`, role: "assistant", text: `Reply${answer}begins.` });
      waits.push(await shown(`Reply${answer}begins`));
      if (how === "word by word") handlers.onStreamEnd();
    }
    expect(waits.sort((a, b) => a - b)[2]).toBeLessThan(110);
  });

  it("hands the terminal to the shell on Ctrl-Z and takes it back on fg", async () => {
    const [columns, rows] = [90, 30];
    const [stdout, stdin] = [new ScreenStdout(columns, rows), new QuietStdin()];
    let raw = false;
    vi.spyOn(stdin, "setRawMode").mockImplementation((...[on]: unknown[]) => {
      raw = on === true;
    });
    /** The cursor and its row on a terminal that got `written`. */
    const cursorAfter = async (written: string) => {
      const terminal = new Terminal({
        cols: columns,
        rows,
        allowProposedApi: true,
        convertEol: true,
      });
      await new Promise<void>((resolve) => terminal.write(written, resolve));
      const { cursorX, cursorY } = terminal.buffer.active;
      const row = terminal.buffer.active.getLine(cursorY)?.translateToString(true) ?? "";
      terminal.dispose();
      const visible = written.lastIndexOf(`${ESC}[?25h`) > written.lastIndexOf(`${ESC}[?25l`);
      return { visible, before: row.slice(0, cursorX).replace(/^\W+/u, "") };
    };
    const inTheDraft = { visible: true, before: "draft" };
    await openChat(stdout, stdin);
    stdin.type("draft");
    await vi.waitFor(
      async () => expect(await cursorAfter(stdout.written)).toEqual(inTheDraft),
      patient,
    );
    expect(raw).toBe(true);

    let stopped: { readonly raw: boolean; readonly written: string } | undefined;
    let resumed: typeof stopped;
    vi.spyOn(process, "kill").mockImplementation(() => {
      // The process stands still here, until the shell's fg.
      stopped = { raw, written: stdout.written };
      process.emit("SIGCONT");
      resumed = { raw, written: stdout.written };
      return true;
    });
    stdin.type("\u001a");
    await vi.waitFor(() => expect(resumed).toBeDefined(), patient);
    expect(stopped?.raw).toBe(false);
    expect((await cursorAfter(stopped!.written)).visible).toBe(true);
    // Keys reach the chat one by one again, and the first frame has the cursor back in the draft.
    expect(resumed?.raw).toBe(true);
    expect(await cursorAfter(resumed!.written)).toEqual(inTheDraft);
  });
  it("takes keys one by one, and whole pastes, after a stop it did not ask for", async () => {
    const stdout = new ScreenStdout(100, 30);
    const stdin = new QuietStdin();
    // The terminal's mode, and the mode Node believes it has: Node does not set that one again.
    const terminal = { raw: false, believed: false };
    stdin.setRawMode = (on?: boolean): void => {
      if (terminal.believed === (on === true)) return;
      terminal.believed = on === true;
      terminal.raw = terminal.believed;
    };
    await openChat(stdout, stdin);
    expect(terminal.raw).toBe(true);
    terminal.raw = false; // the shell's doing, while the chat is stopped
    stdout.take();
    process.emit("SIGCONT");
    expect(terminal.raw).toBe(true);
    expect(stdout.take()).toContain(`${ESC}[?2004h`);
  });
  it("draws at the terminal's new size when that changed while the chat was stopped", async () => {
    const stdout = new ScreenStdout(100, 30);
    await openChat(stdout, new QuietStdin());
    /** Where the message box ends at the right. */
    const boxEnds = (): number => /^ *─{20,}/mu.exec(textOf(stdout))?.[0].length ?? 0;
    await vi.waitFor(() => expect(boxEnds()).toBeGreaterThan(90), patient);
    stdout.terminal.resize(80, 24); // the shell gets the signal for this, not the chat
    process.emit("SIGCONT");
    expect([stdout.columns, stdout.rows]).toEqual([80, 24]);
    await vi.waitFor(() => expect(boxEnds()).toBeLessThanOrEqual(80), patient);
    expect(boxEnds()).toBeGreaterThan(70);
  });
  it("keeps the scroll bar and the own message when the window grows while one reads further up", async () => {
    const stdout = new ScreenStdout(80, 24);
    const stdin = new QuietStdin();
    const handlers = await openChat(stdout, stdin);
    handlers.onMessage({ id: "u1", role: "user", text: "tell me all of it" });
    const points = Array.from({ length: 150 }, (_, at) => `- point ${at + 1} is one row`);
    handlers.onMessage({ id: "a1", role: "assistant", text: points.join("\n") });
    await vi.waitFor(() => expect(textOf(stdout)).toContain("point 150 is"), patient);
    const signs = (): readonly boolean[] => [
      textOf(stdout).includes("\u2590"),
      textOf(stdout).includes("tell me all of it"),
    ];
    for (let page = 0; page < 3; page += 1) {
      stdin.type(`${ESC}[5~`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await vi.waitFor(() => expect(signs()).toEqual([true, true]), patient);
    stdout.resizeTo(80, 50);
    await new Promise((resolve) => setTimeout(resolve, 600)); // nothing is running, and no key comes
    await stdout.screen();
    expect(signs()).toEqual([true, true]);
  });
  it("shows the shell a cursor when the chat hides its own", async () => {
    const stdout = new ScreenStdout(40, 8);
    vi.spyOn(process, "kill").mockReturnValue(true);
    stdout.write(`${ESC}[?25l`);
    suspendTuiToShell({
      canResume: () => true,
      stdout,
      isRawModeSupported: true,
      setRawMode: () => {},
      holdFrames: () => {},
      fullscreen: true,
      onResume: () => {},
    });
    expect(stdout.take().endsWith(`${ESC}[?1049l${CURSOR_AS_IT_WAS}${ESC}[?25h`)).toBe(true);
    process.emit("SIGCONT");
    expect(stdout.take()).toContain(`${ESC}[?1049h${ESC}[?25l`);
  });
  it("shows every row of a command with tabs, in place, through whole repaints and a resize", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const stdout = new ScreenStdout(100, 34);
    const stdin = new QuietStdin();
    const handlers = await openChat(stdout, stdin);
    handlers.onStatus({ busy: true, statusLabel: "waiting" });
    handlers.onApproval(APPROVAL);
    const squeezed = (): string => textOf(stdout).replace(/[\s│]+/g, "");
    // All rows have room, so they stand on the question from the start.
    const expectWholeCard = (when: string): void => {
      const shown = squeezed();
      for (const line of APPROVAL.command.split("\n"))
        expect(shown, when).toContain(line.replace(/\s+/g, ""));
    };
    await vi.waitFor(() => expectWholeCard("first frame"), patient);
    expect(squeezed()).not.toContain("Showtherest");
    for (const columns of [100, 95, 90, 80]) {
      if (columns !== 100) stdout.resizeTo(columns, 34);
      await vi.waitFor(() => expectWholeCard(`${columns} columns`), patient);
      now += 11_000; // the next change repaints the whole screen
      stdout.take();
      await vi.waitFor(() => expect(stdout.written.includes(CLEAR)).toBe(true), patient);
      const whole = await stdout.screen();
      expectWholeCard(`${columns} columns, whole repaint`);
      stdout.take();
      await vi.waitFor(() => expect(stdout.written.includes(FRAME_START)).toBe(true), patient);
      const updated = await stdout.screen();
      expect(updated.filter((row, y) => row !== whole[y]).length).toBeLessThanOrEqual(1); // only the timer of the message
      expectWholeCard(`${columns} columns, row update`);
    }
  }, 120_000);
  it("animates a running tool without repainting the screen, and /clear redraws it whole", async () => {
    holdClock();
    const [columns, rows] = [250, 60];
    const stdout = new ScreenStdout(columns, rows);
    const stdin = new QuietStdin();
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
    const instance = inkRender(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        stepsOpen
        columns={columns}
        rows={rows}
        fullscreen
        env={{ OMEGA_TUI_FULLSCREEN_MOUSE: "0" }}
        keymapStore={{ load: () => ({}), save: () => {} }}
        detectReusableLogins={() => []}
      />,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stderr: stdout as unknown as NodeJS.WriteStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    cleanups.push(() => {
      instance.unmount();
      instance.cleanup();
    });
    await vi.waitFor(() => expect(textOf(stdout)).toContain("Ask anything"), patient);
    handlers?.onMessage({ id: "u1", role: "user", text: "find itemCount" });
    handlers?.onMessage({
      id: "a1",
      role: "assistant",
      text: Array.from({ length: 80 }, (_, i) => `answer line ${i} ${"word ".repeat(30)}`).join(
        "\n\n",
      ),
    });
    handlers?.onStatus({ busy: true, statusLabel: "thinking" });
    handlers?.onTool({ id: "t1", name: "grep", state: "running", detail: "itemCount" });
    await vi.waitFor(() => expect(textOf(stdout)).toContain("Grep · itemCount (1s)"), patient);
    stdout.take();
    const countFrames = (written: string): number => written.split(FRAME_START).length - 1;
    await vi.waitFor(() => expect(countFrames(stdout.written)).toBeGreaterThanOrEqual(10), patient);
    const animated = stdout.take();
    expect(animated.includes(CLEAR)).toBe(false);
    // The activity line and the tool's clock, a few hundred bytes; the whole screen is over 10,000.
    expect(animated.length / countFrames(animated)).toBeLessThan(600);

    handlers?.onTool({ id: "t1", name: "grep", state: "ok", detail: "itemCount" });
    handlers?.onStatus({ busy: false, statusLabel: "ready" });
    await vi.waitFor(() => expect(textOf(stdout)).not.toContain("esc to interrupt"), patient);
    stdout.take();
    stdin.type("/clear");
    await vi.waitFor(() => expect(textOf(stdout)).toContain("/clear"), patient);
    stdin.type("\r");
    await vi.waitFor(() => expect(textOf(stdout)).not.toContain("answer line"), patient);
    await vi.waitFor(() => expect(textOf(stdout)).toContain("Ask anything"), patient);
    expect(stdout.written.includes(CLEAR)).toBe(true);
    expect(stdout.written.includes(CLEAR_SCROLLBACK)).toBe(false);
  }, 120_000);
});
describe("consent cards on a slow screen", () => {
  const FRAME_MS = 300;
  const ENTER = "\r";
  /** A clock this test owns: a frame moves it, by what the terminal takes to show it, and `rest`. */
  function slowScreen() {
    const clock = { now: 10_000 };
    vi.spyOn(performance, "now").mockImplementation(() => clock.now);
    vi.spyOn(Date, "now").mockImplementation(() => clock.now);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const stdout = new ScreenStdout(100, 34);
    const stdin = new QuietStdin();
    let shownAt = 0;
    let marker = "";
    stdout.onWrite = (chunk) => {
      if (!chunk.includes(FRAME_START)) return;
      clock.now += FRAME_MS;
      if (marker !== "" && chunk.includes(marker)) {
        shownAt = clock.now;
        marker = "";
      }
    };
    const instance = mount(<Frame>{<Text>working</Text>}</Frame>, stdout, { stdin });
    instance.rerender(<Frame>{<Text>working on it</Text>}</Frame>); // the screen now rests for 900 ms
    return {
      clock,
      stdout,
      instance,
      watch: (text: string): void => {
        shownAt = 0;
        marker = text;
      },
      shownAt: (): number => shownAt,
      /** The app waits for keys this long. */
      rest: (ms: number): void => {
        for (let left = ms; left > 0; left -= 50) {
          clock.now += Math.min(50, left);
          vi.advanceTimersByTime(Math.min(50, left));
        }
      },
      type: (key: string): void => stdin.type(key),
      press: async (key: string): Promise<void> => {
        await new Promise((resolve) => setImmediate(resolve));
        stdin.type(key);
        // What the key changed is drawn in one turn of the event loop and on the terminal in the next.
        for (let turn = 0; turn < 3; turn += 1)
          await new Promise((resolve) => setImmediate(resolve));
      },
    };
  }
  const Frame = ({ children }: { readonly children: ReactElement }) => {
    const { stdout } = useStdout();
    return (
      <Box flexDirection="column" height={stdout.rows} width={stdout.columns}>
        {children}
      </Box>
    );
  };
  const approval = (id: string, onDecide: () => void, columns = 100) => (
    <Frame>
      <ApprovalOverlay
        key={id}
        theme={defaultTuiTheme}
        request={{ ...APPROVAL, id, command: `touch /tmp/${id}` }}
        columns={columns}
        rows={34}
        onDecide={onDecide}
      />
    </Frame>
  );
  /** The time a card has stood begins with its frame on the terminal, never before. */
  it.each([
    ["does not take a key until it has been on the terminal for a moment", -1],
    ["takes one after that", 1],
  ])("an approval card and a second one in its place: %s", async (_, offset) => {
    const press = async (
      screen: ReturnType<typeof slowScreen>,
      decided: ReturnType<typeof vi.fn>,
      newFor = QUESTION_NEW_MS,
    ) => {
      expect(screen.shownAt(), "on the terminal before it takes a key").toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 50)); // the input that waited is read
      screen.rest(newFor + offset);
      await screen.press("1");
      await keyAlone();
      expect(decided.mock.calls).toEqual(offset < 0 ? [] : [["once"]]);
    };
    const screen = slowScreen();
    const [first, second] = [vi.fn(), vi.fn()];
    screen.watch("touch /tmp/first");
    screen.instance.rerender(approval("first", first));
    await press(screen, first);
    screen.rest(FIRST_REPEAT_MS); // or the next "1" may be this one, still held down
    // The screen rests after that frame: the next card must not wait for its turn, nor inherit the clock.
    screen.watch("touch /tmp/second");
    screen.instance.rerender(approval("second", second));
    // The card needs care: the key that answered the first one answers the second one a little later.
    await press(screen, second, offset < 0 ? QUESTION_NEW_MS : SAME_KEY_AGAIN_MS);
  });
  it.each([
    ["no resize", []],
    ["a narrower terminal", [[80, 34]]],
    ["a shorter terminal", [[100, 22]]],
    [
      "a narrower terminal and back",
      [
        [80, 34],
        [100, 34],
      ],
    ],
  ])("a key right after %s counts: the person had seen the card", async (_, sizes) => {
    const screen = slowScreen();
    const decided = vi.fn();
    screen.instance.rerender(approval("open", decided));
    await new Promise((resolve) => setTimeout(resolve, 50));
    screen.rest(5_000);
    await new Promise((resolve) => setTimeout(resolve, 50)); // everything the open card had to draw is drawn
    for (const [columns, rows] of sizes) screen.stdout.resizeTo(columns!, rows!);
    screen.type("1"); // in the same turn: no render between the two
    await screen.press("");
    await keyAlone();
    expect(decided.mock.calls).toEqual([["once"]]);
  });
  it("a card that comes while the terminal is behind waits for nothing, and neither does what a key changes on it", async () => {
    const screen = slowScreen();
    const decided = vi.fn();
    screen.stdout.writableLength = 5_000;
    screen.watch("touch /tmp/open");
    screen.instance.rerender(approval("open", decided));
    expect(screen.shownAt(), "written before it takes a key").toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    screen.rest(QUESTION_NEW_MS - 1);
    await screen.press("1");
    await keyAlone();
    expect(decided).not.toHaveBeenCalled(); // its time began when it was written
    screen.rest(5_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const before = screen.clock.now;
    await screen.press(`${ESC}[B`);
    expect(screen.clock.now, "the arrow is drawn").toBeGreaterThan(before);
  });
  it("each arrow on an open card is on the terminal before the next key, not at the frame's turn", async () => {
    const screen = slowScreen();
    screen.instance.rerender(approval("open", vi.fn()));
    screen.rest(5_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const arrow of [`${ESC}[A`, `${ESC}[B`, `${ESC}[A`]) {
      const before = screen.clock.now;
      await screen.press(arrow);
      expect(screen.clock.now, "a frame takes time on this screen").toBeGreaterThan(before);
    }
  });
  it.each([0, 5_000])("a key on an open card %i ms after a stop from outside counts too", async (afterMs) => {
    const screen = slowScreen();
    const decided = vi.fn();
    screen.instance.rerender(approval("open", decided));
    await new Promise((resolve) => setTimeout(resolve, 50));
    screen.rest(5_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    process.emit("SIGCONT"); // draws the card again
    screen.rest(afterMs);
    screen.type("1"); // in the same turn: no render between the two
    await screen.press("");
    await keyAlone();
    expect(decided.mock.calls).toEqual([["once"]]);
  });
  it("an open card is written again within a second when something else draws over it", async () => {
    const stdout = new ScreenStdout(100, 34);
    const instance = mount(
      <Frame>
        <Text> </Text>
      </Frame>,
      stdout,
    );
    instance.rerender(approval("open", vi.fn()));
    const rows = (): string[] => {
      const { active } = stdout.terminal.buffer;
      return Array.from({ length: 34 }, (_, y) =>
        active.getLine(active.baseY + y)!.translateToString(),
      );
    };
    const command = (): number => rows().findIndex((line) => line.includes("touch /tmp/open"));
    await vi.waitFor(() => expect(command()).toBeGreaterThanOrEqual(0), patient);
    const at = command();
    const drawn = rows()[at];
    stdout.terminal.write(`${ESC}[${at + 1};3Hstray output from another program`);
    await vi.waitFor(() => expect(rows()[at]).toContain("stray output"), { interval: 5 });
    stdout.take();
    await vi.waitFor(() => expect(rows()[at]).toBe(drawn), { timeout: 5_000 });
    expect(stdout.written).not.toContain(CLEAR); // no blank screen in between
  });
  it.each([
    ["ignores its remember key until it has been on the terminal for a moment", -1],
    ["takes it after that", 1],
  ])("the trust card %s", async (_, offset) => {
    const screen = slowScreen();
    const decided = vi.fn();
    screen.watch("Not now, allow nothing more");
    screen.instance.rerender(
      <Frame>
        <TrustPrompt
          theme={defaultTuiTheme}
          ceremony={buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" })}
          columns={100}
          onDecide={decided}
        />
      </Frame>,
    );
    expect(screen.shownAt(), "on the terminal before it takes a key").toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 50)); // the input that waited is read
    screen.rest(QUESTION_NEW_MS + offset);
    await screen.press(" ");
    await keyAlone();
    await screen.press(`${ESC}[B`); // Space takes the mark away
    await keyAlone();
    await screen.press(ENTER);
    await keyAlone();
    if (offset > 0)
      expect(decided).toHaveBeenCalledWith(expect.objectContaining({ remember: true }));
    else expect(decided).not.toHaveBeenCalledWith(expect.objectContaining({ remember: true }));
  });
});
