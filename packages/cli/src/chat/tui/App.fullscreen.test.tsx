import { messageBoxAt, messageBoxText } from "./message-box.test-helper.js";
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * Ink paints nothing interactive when it believes it runs in CI (`is-in-ci`, read once at import), which
 * would make this terminal-level test vacuous on a CI runner. Pin it off before Ink loads.
 */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION, FORCE_COLOR: process.env.FORCE_COLOR };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  process.env.FORCE_COLOR = "3"; // the surfaces are read back out of the terminal
  return saved;
});

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { render as inkRender } from "ink";
import { Terminal } from "@xterm/headless";
import { ChatApp } from "./App.js";
import { surfaceEdge } from "./page.js";
import { defaultTuiTheme, rolesOf } from "./theme.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import { onlyWheelsHere } from "./pointing-devices.js";
import { usualRows } from "./wheel-step.js";

afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** A TTY-shaped stdout that feeds every byte Ink writes into a headless terminal of the same size. */
class TerminalStdout extends EventEmitter {
  readonly isTTY = true;
  constructor(readonly columns: number, readonly rows: number, private readonly terminal: Terminal) {
    super();
  }
  /** Called with every write that stands on the screen. */
  onScreen: (() => void) | undefined;
  write = (chunk: string): boolean => {
    this.terminal.write(chunk, () => this.onScreen?.());
    return true;
  };
}

/** A TTY-shaped stdin the test types into: Ink pulls each chunk with `read()` after a `readable` event. */
class KeyStdin extends EventEmitter {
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

const STATUS: TuiStatus = {
  model: "sim-model", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0,
  costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready"
};

// The exact answer of the PTY sweep's `#sim:code` mock: prose, a 30-line fence, then a last line.
const CODE_ANSWER = "Here is code:\n\n```js\n"
  + Array.from({ length: 30 }, (_, i) => `const v${i} = ${i} * 2; // ${"x".repeat(i)}`).join("\n")
  + "\n```\nDone.";

const ESC = String.fromCharCode(27);
/** The one line about what came below while one reads further up. */
const NEWS = /^ *↓ New messages \u00b7 Jump to bottom \(End\) *$/mu;
const PAGE_UP = `${ESC}[5~`;
const PAGE_DOWN = `${ESC}[6~`;
const SHIFT_PAGE_UP = `${ESC}[5;2~`;
const SHIFT_PAGE_DOWN = `${ESC}[6;2~`;
const ALT_PAGE_UP = `${ESC}[5;3~`;
const END = `${ESC}[4~`;
const SECOND_ANSWER = "Second reply:\n" + Array.from({ length: 24 }, (_, i) => `settling row ${i}`).join("\n");

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The rows on screen. `--fullscreen` draws on the ALTERNATE buffer (no scrollback), so the screen is
 * the whole truth — read the active buffer after `ESC[?1049h`, never the normal buffer's scrollback.
 */
function screen(terminal: Terminal): string[] {
  const buffer = terminal.buffer.active;
  // The scroll bar in the last column is no part of the words.
  return Array.from({ length: terminal.rows }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true).replace(/\u2590$/u, "").trimEnd() ?? "");
}

/** Whether the scroll bar is there: then the chat stands further up than its newest line. */
const hasBar = (terminal: Terminal): boolean => {
  const { active } = terminal.buffer;
  return Array.from({ length: terminal.rows }, (_, i) => active.getLine(active.baseY + i)?.translateToString(true) ?? "").some((row) => row.endsWith("\u2590"));
};

interface Harness {
  readonly terminal: Terminal;
  readonly stdout: TerminalStdout;
  readonly stdin: KeyStdin;
  readonly handlers: () => TuiEventHandlers;
  readonly submitted: string[];
  readonly controller: ChatTuiController;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function mountFullscreen(columns: number, rows: number, copied?: string[], decide?: (id: string, decision: string) => void, atBottom = true): Promise<Harness> {
  const terminal = new Terminal({ cols: columns, rows, scrollback: 1000, allowProposedApi: true, convertEol: true });
  // What `omega chat --fullscreen` writes before the first frame (entry.tsx): alt-screen + cursor home.
  if (atBottom) terminal.write(`${ESC}[?1049h${ESC}[H`);
  else terminal.write("shell line\r\n");
  const stdout = new TerminalStdout(columns, rows, terminal);
  const stdin = new KeyStdin();
  const submitted: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(h) { handlers = h; h.onStatus({ statusLabel: "ready", busy: false }); },
    stop() { handlers = undefined; },
    submit(text) { submitted.push(text); handlers?.onStatus({ busy: true, statusLabel: "thinking" }); },
    interrupt() {},
    resolveApproval(id, decision) { decide?.(id, String(decision)); },
  };
  const instance = inkRender(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      fullscreen={atBottom}
      env={copied === undefined ? { OMEGA_TUI_FULLSCREEN_MOUSE: "0" } : {}}
      {...(copied !== undefined ? { copyToClipboard: (text: string) => { copied.push(text); return "clipboard" as const; } } : {})}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false }
  );
  cleanups.push(() => { instance.unmount(); instance.cleanup(); terminal.dispose(); });
  await vi.waitFor(() => expect(terminal.buffer.active.type).toBe(atBottom ? "alternate" : "normal"));
  await vi.waitFor(() => expect(screen(terminal).join("\n")).toContain("What should we do?"));
  const liveHandlers = (): TuiEventHandlers => {
    // A render loop or a thrown render unmounts the app, which stops the controller: say so, with the screen.
    if (handlers === undefined) throw new Error(`the app stopped its controller mid-session:\n${screen(terminal).join("\n")}`);
    return handlers;
  };
  return { terminal, stdout, stdin, handlers: liveHandlers, submitted, controller };
}

/**
 * Ask, stream the `#sim:code` answer the way the mock paces it (small chunks, a few ms apart), hold the stream open
 * until all of it was drawn, then settle the turn.
 */
async function askForCode(harness: Harness): Promise<void> {
  harness.stdin.type("show code");
  await pause(60);
  harness.stdin.type("\r");
  await vi.waitFor(() => expect(harness.submitted).toContain("show code"));
  for (let at = 0; at < CODE_ANSWER.length; at += 8) {
    harness.handlers().onStreamDelta(CODE_ANSWER.slice(at, at + 8));
    await pause(6);
  }
  // Keep the turn open until the whole answer stands there: its end is on the screen, above the composer.
  await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/const v29 = /), { timeout: 10_000 });
  await pause(300);
  expect(screen(harness.terminal).join("\n"), "mid-stream: the composer is still on screen").toMatch(/^ *(?:┌ You, write here ─*┐|▀+) *$/mu);
  harness.handlers().onStreamEnd();
  harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
  await pause(250);
  harness.handlers().onStatus({ contextUsed: 3_000, contextMax: 100_000 });
  await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toMatch(/working…|Esc or Ctrl-C to interrupt/));
  await pause(200);
}

const CODE_ROW = /^ *const v(\d+) = \1 \* 2; \/\/ ?(x*)$/;

/**
 * Every row of the frame is intact: code rows are whole, the numbers visible are
 * consecutive (no row painted over another), the prose keeps its first character, and the header and
 * composer boxes keep their borders. Returns the code line numbers on screen.
 */
function expectIntactFrame(rows: readonly string[], label: string): number[] {
  const frame = rows.join("\n");
  const numbers: number[] = [];
  for (const row of rows.map((one) => one.replace(/^ *(?:◆ (?:Omega)? *)?/u, "").replace(/ {3,}JavaScript$/u, ""))) {
    if (/const v\d+ =/.test(row)) {
      const match = CODE_ROW.exec(row);
      expect(match, `${label}: code row broken: ${JSON.stringify(row)}\n${frame}`).not.toBeNull();
      expect(match![2]!.length, `${label}: code row lost characters\n${frame}`).toBe(Number(match![1]));
      numbers.push(Number(match![1]));
    }
    if (row.includes("ere is code")) expect(row, `${label}: prose row broken\n${frame}`).toBe("Here is code:");
    if (row.includes("Done.")) expect(row, `${label}: last line not on its own row\n${frame}`).toBe("Done.");
    if (row.includes("What should we do?")) expect(row, `${label}: the message box lost its name\n${rows[rows.indexOf(row) - 1]}\n${frame}`).toMatch(/^[ │]*(?:You +)?What/u);
  }
  numbers.forEach((n, i) => {
    if (i > 0) expect(n, `${label}: code rows not consecutive (${numbers.join(",")})\n${frame}`).toBe(numbers[i - 1]! + 1);
  });
  return numbers;
}

/** The row of the message box. */
const find = (rows: readonly string[]): number => messageBoxAt(rows);

function rowIndex(rows: readonly string[], pattern: RegExp): number {
  return rows.findIndex((row) => pattern.test(row));
}

describe("--fullscreen settled transcript (F35)", () => {
  it("says in its first words, at the top of the window, what Omega may do, and they scroll away with the chat", async () => {
    const harness = await mountFullscreen(80, 24);
    harness.handlers().onMessage({ id: "start-safety-1", role: "system", text: "This folder is not trusted yet. /trust changes that." });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/^ *Omega in \S.*\n *This folder is not trusted yet\. \/trust changes that\.\n\n/u));
    expect(screen(harness.terminal).join("\n").match(/This folder is not trusted yet\./gu)).toHaveLength(1);
    expect(screen(harness.terminal).join("\n")).toContain("Try: explain this project");
    harness.handlers().onMessage({ id: "u-9", role: "user", text: "hello" });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/Omega in \S.*\n *This folder is not trusted yet\. \/trust changes that\.\n\n *You {2}hello\n/u));
    expect(screen(harness.terminal).join("\n")).not.toContain("Try: ");
    harness.handlers().onMessage({ id: "a-9", role: "assistant", text: Array.from({ length: 30 }, (_, row) => `- line ${row}`).join("\n") });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("line 29"));
    expect(screen(harness.terminal).join("\n")).not.toContain("Omega in ");
  });

  it("of a line about what Omega may do that comes after the first message, only what the bottom rows do not say stands in the chat", async () => {
    const harness = await mountFullscreen(80, 24);
    harness.handlers().onMessage({ id: "u-9", role: "user", text: "hello" });
    harness.handlers().onMessage({ id: "start-safety-1", role: "system", text: "Omega asks before it edits files. Commands can also change files outside this folder." });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/^ *You {2}hello\n\n *◆ Commands can also change files outside this folder\./mu));
    expect(screen(harness.terminal).join("\n")).not.toContain("asks before it edits");
  });

  it("draws no note that is not shown, and says nothing above the chat", async () => {
    const harness = await mountFullscreen(80, 24);
    const { onMessage } = harness.handlers();
    onMessage({ id: "reduced-trust-1", role: "system", text: "this directory is running REDUCED" });
    onMessage({ id: "evidence-1", role: "system", text: "Tool ran · result received" });
    const rows = Array.from({ length: 40 }, (_, row) => `- line ${row}`).join("\n");
    onMessage({ id: "a1", role: "assistant", text: rows });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("line 39"));
    await pause(100);
    expect(screen(harness.terminal).join("\n")).not.toMatch(/PgUp|earlier|older message|REDUCED|result received/u);
  });

  for (const [columns, rows] of [[80, 24], [80, 30], [80, 40], [110, 24], [110, 30], [110, 40]] as const) {
    it(`a code answer taller than a ${columns}x${rows} alternate screen settles intact and scrolls through every line`, async () => {
      const harness = await mountFullscreen(columns, rows);
      await askForCode(harness);

      // The settled frame, pinned to the newest line: the end of the code box, then `Done.` below it.
      const settled = screen(harness.terminal);
      const shown = expectIntactFrame(settled, "settled");
      expect(shown.length, settled.join("\n")).toBeGreaterThan(0);
      expect(shown.at(-1), settled.join("\n")).toBe(29);
      const done = rowIndex(settled, /^ *Done\.$/);
      expect(done, settled.join("\n")).toBeGreaterThan(0);
      expect(settled[done - 1], settled.join("\n")).toBe("");
      // In a window with room for it the surface of the code ends with half a row of air.
      expect(settled[/▀{20}/u.test(settled[done - 2]!) ? done - 3 : done - 2], settled.join("\n")).toMatch(/const v29 = /);
      // The first words have scrolled away: the rows are the conversation's.
      expect(settled.join("\n")).not.toContain("Omega in ");

      // PageUp walks back through the whole answer; every intermediate frame is intact.
      const seen = new Set(shown);
      let frame = settled;
      for (let press = 0; press < 12 && !frame.join("\n").includes("Here is code:"); press += 1) {
        const before = frame.join("\n");
        harness.stdin.type(PAGE_UP);
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toBe(before), { timeout: 5_000 });
        await pause(80);
        frame = screen(harness.terminal);
        for (const n of expectIntactFrame(frame, `after ${press + 1} PageUp`)) seen.add(n);
      }
      // The top of the conversation: what the person said, the name of Omega, then the answer's first line intact.
      const you = rowIndex(frame, /^ *You {2,}show code$/);
      expect(you, frame.join("\n")).toBeGreaterThanOrEqual(0);
      const below = frame.slice(you + 1).map((row) => row.trim()).filter((row) => !/^▀*$/u.test(row)).join(" ");
      expect(below, frame.join("\n")).toMatch(/^◆ +(?:Omega +)?(?:◆ )?Here is code:/u);
      expect([...seen].sort((a, b) => a - b), "every code line was on screen at some scroll position").toEqual(Array.from({ length: 30 }, (_, i) => i));

      // PageDown comes back to the newest line.
      for (let press = 0; press < 12 && rowIndex(frame, /^ *Done\.$/) < 0; press += 1) {
        const before = frame.join("\n");
        harness.stdin.type(PAGE_DOWN);
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toBe(before), { timeout: 5_000 });
        await pause(80);
        frame = screen(harness.terminal);
        expectIntactFrame(frame, `after ${press + 1} PageDown`);
      }
      expect(rowIndex(frame, /^ *Done\.$/), frame.join("\n")).toBeGreaterThan(0);
    }, 30_000);
  }

  it("a page moves more than one line in a window of ten rows, and passes over no line", async () => {
    const harness = await mountFullscreen(80, 10);
    harness.stdin.type("show rows");
    await pause(60);
    harness.stdin.type("\r");
    await vi.waitFor(() => expect(harness.submitted).toContain("show rows"));
    const answer = Array.from({ length: 24 }, (_, i) => `counted row ${i}.`).join("\n");
    harness.handlers().onStreamDelta(answer);
    harness.handlers().onStreamEnd();
    harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    const rowsShown = (): number[] => screen(harness.terminal).flatMap((line) => /counted row (\d+)\./u.exec(line)?.[1] ?? []).map(Number);
    await vi.waitFor(() => expect(rowsShown()).toContain(23), { timeout: 5_000 });
    await pause(80);

    const seen = new Set(rowsShown());
    const newest = [Math.max(...seen)];
    for (let press = 0; press < 30 && !seen.has(0); press += 1) {
      const before = screen(harness.terminal).join("\n");
      harness.stdin.type(PAGE_UP);
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toBe(before), { timeout: 5_000 });
      await pause(60);
      const shown = rowsShown();
      for (const row of shown) seen.add(row);
      newest.push(Math.max(...shown));
    }
    expect([...seen].sort((a, b) => a - b), "no row was passed over").toEqual(Array.from({ length: 24 }, (_, i) => i));
    expect((newest[1] ?? 0) - (newest[2] ?? 0), newest.join(" ")).toBeGreaterThan(1);
  }, 30_000);

  it("keeps a scrolled row anchored while a later reply grows, and End follows latest", async () => {
    const harness = await mountFullscreen(80, 24);
    await askForCode(harness);

    harness.stdin.type("second output");
    await pause(60);
    harness.stdin.type("\r");
    await vi.waitFor(() => expect(harness.submitted).toContain("second output"));
    const streamPrefixLength = 32;
    for (let at = 0; at < streamPrefixLength; at += 8) {
      harness.handlers().onStreamDelta(SECOND_ANSWER.slice(at, at + 8));
      await pause(6);
    }

    const beforeScroll = screen(harness.terminal).join("\n");
    harness.stdin.type(PAGE_UP);
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toBe(beforeScroll), { timeout: 5_000 });
    await pause(100);
    const scrolled = screen(harness.terminal);
    const anchoredRow = scrolled.find((row) => /^ *const v\d+ =/.test(row));
    expect(anchoredRow, scrolled.join("\n")).toBeDefined();

    for (let at = streamPrefixLength; at < SECOND_ANSWER.length; at += 8) {
      harness.handlers().onStreamDelta(SECOND_ANSWER.slice(at, at + 8));
      await pause(6);
    }
    await pause(300);
    expect(screen(harness.terminal), "the first visible row moved while the reply streamed").toContain(anchoredRow!);

    harness.handlers().onStreamEnd();
    harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await pause(250);
    const beforeEnd = screen(harness.terminal).join("\n");
    harness.stdin.type(END);
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toBe(beforeEnd), { timeout: 5_000 });
    const latest = screen(harness.terminal);
    expect(latest.join("\n")).not.toMatch(NEWS);
    expect(latest.join("\n")).toContain("settling row 23");
  }, 30_000);

  const paragraphs = (count: number): string => Array.from({ length: count }, (_, i) => `paragraph ${i} of the answer\n\n`).join("");
  const shownParagraphs = (harness: Harness): number[] =>
    screen(harness.terminal).flatMap((row) => { const match = /paragraph (\d+) of/u.exec(row); return match === null ? [] : [Number(match[1])]; });
  async function ask(harness: Harness, text: string): Promise<void> {
    harness.stdin.type(text);
    await pause(60);
    harness.stdin.type("\r");
    await vi.waitFor(() => expect(harness.submitted).toContain(text));
  }

  it("reads the start of an answer while the rest is written, stays there when it is finished, and Enter goes down", async () => {
    const harness = await mountFullscreen(80, 24);
    await ask(harness, "a long one");
    harness.handlers().onStreamDelta(paragraphs(60));
    await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(59));

    for (let press = 0; press < 12 && !shownParagraphs(harness).includes(0); press += 1) {
      harness.stdin.type(PAGE_UP);
      await pause(60);
    }
    harness.stdin.type(PAGE_DOWN);
    await pause(100);
    const read = shownParagraphs(harness);
    expect(read.length, screen(harness.terminal).join("\n")).toBeGreaterThan(4);
    // Only the star comes beside the name of Omega when the turn is finished.
    const firstRows = (): string[] => screen(harness.terminal).slice(0, 12).map((row) => row.replace("\u25c6 Omega", "  Omega"));
    const place = firstRows();

    // Every frame on the way counts, not only the last one.
    const moved: string[] = [];
    harness.stdout.onScreen = () => {
      const now = firstRows();
      if (now.join("\n") !== place.join("\n")) moved.push(now.join("\n"));
    };
    for (let i = 60; i < 90; i += 1) {
      harness.handlers().onStreamDelta(`paragraph ${i} of the answer\n\n`);
      await pause(10);
    }
    expect(screen(harness.terminal).join("\n"), "it only grows").not.toMatch(NEWS);
    harness.handlers().onStreamEnd();
    harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await pause(300);
    harness.stdout.onScreen = undefined;
    expect(moved, `moved ${moved.length} times`).toEqual([]);
    expect(shownParagraphs(harness).slice(0, read.length), "the row about the running work went, so there can be more below").toEqual(read);

    expect(screen(harness.terminal).join("\n"), "it is the answer that one reads").not.toMatch(NEWS);
    // While Ctrl+R searches the old messages, Enter takes the one that was found.
    harness.stdin.type(String.fromCharCode(18));
    await pause(100);
    harness.stdin.type(ESC);
    await pause(200);
    expect(shownParagraphs(harness).slice(0, read.length), "Esc ended the search and nothing else").toEqual(read);
    harness.stdin.type("\r");
    await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(89));
    expect(screen(harness.terminal).join("\n")).not.toMatch(NEWS);
    expect(harness.submitted).toEqual(["a long one"]);
  }, 30_000);

  it("while Omega works the first Esc goes to the newest line and the next one stops, also when both come at once", async () => {
    for (const between of [250, 50]) {
      const harness = await mountFullscreen(100, 24);
      let stops = 0;
      harness.controller.interrupt = () => { stops += 1; };
      await ask(harness, "a long one");
      harness.handlers().onStreamDelta(paragraphs(60));
      await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(59));
      harness.stdin.type(PAGE_UP);
      await vi.waitFor(() => expect(shownParagraphs(harness)).not.toContain(59));
      harness.stdin.type(ESC);
      await pause(between);
      if (between > 200) expect(shownParagraphs(harness)).toContain(59);
      expect(stops).toBe(0);
      harness.stdin.type(ESC);
      await vi.waitFor(() => expect(stops).toBe(1));
      expect(shownParagraphs(harness)).toContain(59);
    }
  }, 30_000);

  it("Esc goes down when nothing runs, a message that was begun stays, and two of them still bring the last one back", async () => {
    const harness = await mountFullscreen(80, 24);
    await ask(harness, "a long one");
    harness.handlers().onStreamDelta(paragraphs(60));
    const goUp = async () => {
      for (let press = 0; press < 3; press += 1) { harness.stdin.type(PAGE_UP); await pause(60); }
      await vi.waitFor(() => expect(shownParagraphs(harness)).not.toContain(59));
    };
    await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(59));
    harness.handlers().onStreamEnd();
    harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await pause(200);

    await goUp();
    const place = shownParagraphs(harness);
    // The search of the old messages closes with it, and nothing else.
    harness.stdin.type(String.fromCharCode(18));
    await pause(100);
    harness.stdin.type(ESC);
    await pause(200);
    expect(shownParagraphs(harness)).toEqual(place);
    harness.stdin.type("half");
    await pause(700);
    harness.stdin.type(ESC);
    await pause(200);
    expect(shownParagraphs(harness)).toContain(59);
    expect(messageBoxText(screen(harness.terminal).join("\n"))).toBe("half");
    expect(screen(harness.terminal).join("\n")).not.toContain("Esc again");
    harness.stdin.type(String.fromCharCode(21)); // Ctrl+U
    await pause(700);
    await goUp();

    harness.stdin.type(ESC);
    await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(59));
    expect(screen(harness.terminal).join("\n")).not.toMatch(/^[ │]*a long one▍/mu);
    await pause(700);
    await goUp();
    harness.stdin.type(ESC);
    await pause(150);
    harness.stdin.type(ESC);
    await vi.waitFor(() => expect(screen(harness.terminal).at(-3) ?? "", screen(harness.terminal).join("\n")).toContain("a long one"));
    expect(shownParagraphs(harness)).toContain(59);
    expect(harness.submitted).toEqual(["a long one"]);
  }, 30_000);

  for (const isFurtherUp of [true, false]) {
    it(`the chat stands ${isFurtherUp ? "where one read" : "at its end"} when the team board closes`, async () => {
      const harness = await mountFullscreen(80, 30);
      for (let i = 0; i < 12; i += 1) harness.handlers().onMessage({ id: `a${i}`, role: "assistant", text: `part ${i}\n\n${paragraphs(10)}` });
      await ask(harness, "look at the shop");
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      for (const [sequence, memberId] of ["candidate-0-login-reader", "candidate-1-mail-reader"].entries()) {
        harness.handlers().onSocietyBoardEvent?.({
          protocol: "omega-society-tree-event/v0", runId: "run", sequence, timestamp: new Date().toISOString(), kind: "agent.task.delegated", nodeId: "root",
          metadata: { memberId, subtaskId: memberId, objective: "Read a file" },
        } as Parameters<NonNullable<TuiEventHandlers["onSocietyBoardEvent"]>>[0]);
      }
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/Waiting for the agents/u));
      await pause(200);
      for (let press = 0; isFurtherUp && press < 3; press += 1) { harness.stdin.type(PAGE_UP); await pause(100); }
      const place = shownParagraphs(harness);
      expect(place.length).toBeGreaterThan(3);
      for (let round = 0; round < 2; round += 1) {
        harness.stdin.type(String.fromCharCode(15)); // Ctrl+O
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/Esc back/u));
        await pause(100);
        harness.stdin.type(ESC);
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toMatch(/Enter chooses/u));
        await pause(300);
        expect(shownParagraphs(harness), screen(harness.terminal).join("\n")).toEqual(place);
      }
    }, 30_000);
  }

  it("at the end, the finished answer takes the place of the written one without a jump", async () => {
    const harness = await mountFullscreen(80, 24);
    await ask(harness, "another");
    harness.handlers().onStreamDelta(paragraphs(40) + "The last line.");
    await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(39));
    await pause(200);
    const seen = new Set<string>();
    harness.stdout.onScreen = () => { seen.add(shownParagraphs(harness).join(",")); };
    harness.handlers().onStreamEnd();
    harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("The last line."));
    await pause(300);
    harness.stdout.onScreen = undefined;
    // Never without the answer, never at another part of it than its last rows.
    for (const frame of seen) expect(frame.split(",").map(Number).at(-1), [...seen].join(" | ")).toBe(39);
  }, 30_000);

  it.each([[80, 24], [120, 34]] as const)("a sentence before a step stands once in every picture (%i x %i)", async (columns, rows) => {
    const harness = await mountFullscreen(columns, rows);
    const sentence = "I make a page and a style sheet, then I start it.";
    const at = (words: string): number[] => screen(harness.terminal).flatMap((line, row) => (line.includes(words) ? [row] : []));
    await ask(harness, "another");
    harness.handlers().onStreamDelta(sentence);
    await vi.waitFor(() => expect(at("I make a page")).toHaveLength(1));
    await pause(200);
    const seen = new Set<number>();
    harness.stdout.onScreen = () => { seen.add(at("I make a page").length); };
    // The model begins its call: the sentence is finished, and the running rows have it from now on.
    harness.handlers().onMessage({ id: "a-seg-1-0-x", role: "assistant", text: sentence });
    harness.handlers().onTool({ id: "t1", name: "file_write", detail: "site/index.html", state: "running" });
    await vi.waitFor(() => expect(at(sentence)).toHaveLength(1));
    await pause(300);
    harness.stdout.onScreen = undefined;
    expect([...seen]).toEqual([1]);
  }, 30_000);

  describe.each([[221, 61], [120, 34], [80, 24], [60, 30]] as const)("the answer after a few steps (%i x %i)", (columns, rows) => {
    const rowOf = (harness: Harness, words: string | RegExp): number =>
      screen(harness.terminal).findIndex((line) => (typeof words === "string" ? line.includes(words) : words.test(line)));
    const STEP = /Read .*cart\.js/u;
    // Two kinds by turns, so that each of them is a row.
    const step = (harness: Harness, id: string, name: string, state: "running" | "ok"): void =>
      harness.handlers().onTool({ id, name, detail: name === "grep" ? id : `src/${id}.js`, state, ...(state === "ok" ? { output: "x", summary: "9 lines" } : {}) });
    /** Six steps, a sentence below them, and then so much more that it is the answer. Returns the rows of that sentence, picture by picture. */
    const answerAfterSteps = async (harness: Harness): Promise<{ readonly said: number[]; readonly steps: number; readonly question: number }> => {
      harness.stdin.type("make it faster");
      await pause(60);
      harness.stdin.type("\r");
      await vi.waitFor(() => expect(harness.submitted).toContain("make it faster"));
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      for (const [id, name] of [["cart", "file_read"], ["total", "grep"], ["tax", "file_read"], ["price", "grep"], ["mail", "file_read"], ["send", "grep"]] as const) {
        step(harness, id, name, "running");
        await pause(30);
        step(harness, id, name, "ok");
      }
      await vi.waitFor(() => expect(rowOf(harness, STEP)).toBeGreaterThan(0), { timeout: 5_000 });
      const steps = rowOf(harness, STEP);
      const question = rowOf(harness, "make it faster");
      const said: number[] = [];
      harness.stdout.onScreen = () => {
        const row = rowOf(harness, "The cart is slow.");
        if (row >= 0 && said.at(-1) !== row) said.push(row);
      };
      harness.handlers().onStreamDelta("The cart is slow. ");
      await vi.waitFor(() => expect(said.length).toBeGreaterThan(0), { timeout: 5_000 });
      await pause(200);
      for (let part = 0; part < 4; part += 1) {
        harness.handlers().onStreamDelta(`\n\nPart ${part} says more about it.\n`);
        await pause(80);
      }
      await vi.waitFor(() => expect(rowOf(harness, STEP)).toBe(-1), { timeout: 5_000 });
      await vi.waitFor(() => expect(rowOf(harness, "Part 3")).toBeGreaterThan(0));
      await pause(200);
      harness.stdout.onScreen = undefined;
      return { said, steps, question };
    };

    it("the steps stand right below the question, and when they go the first line of the answer stays in its row", async () => {
      const harness = await mountFullscreen(columns, rows);
      const { said, steps, question } = await answerAfterSteps(harness);
      const text = screen(harness.terminal).join("\n");
      expect(steps - question, text).toBeLessThanOrEqual(4);
      const moves = said.slice(1).map((row, at) => said[at]! - row);
      // Never down. Only where the answer has filled the window it goes up, with each new paragraph.
      if (rows > 30) expect(moves, text).toEqual([]);
      else for (const move of moves) expect([1, 2], `${said.join(", ")}\n${text}`).toContain(move);
      // The question still stands above it, once.
      expect(said.at(-1)! - rowOf(harness, "make it faster"), text).toBeLessThanOrEqual(4);
    }, 30_000);

    it("in a chat that fills the window the first line of the answer never jumps over the steps", async () => {
      const harness = await mountFullscreen(columns, rows);
      harness.handlers().onMessage({ id: "a0", role: "assistant", text: paragraphs(60) });
      await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(59));
      const { said } = await answerAfterSteps(harness);
      const moves = said.slice(1).map((row, at) => said[at]! - row);
      for (const move of moves) expect([1, 2], `${said.join(", ")}\n${screen(harness.terminal).join("\n")}`).toContain(move);
    }, 30_000);
  });

  it.each([[24, "stays where it is"], [40, "stays where it is"], [23, "goes down into the rows of the live row"]] as const)("in a window of %i rows the text of an answer that ends %s", async (rows, what) => {
    const harness = await mountFullscreen(80, rows);
    const paragraph = (): number => rowIndex(screen(harness.terminal), /paragraph 38 of/u);
    await ask(harness, "another");
    harness.handlers().onStreamDelta(paragraphs(40) + "The last line.");
    await vi.waitFor(() => expect(paragraph()).toBeGreaterThan(0));
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("Esc stops"));
    await pause(300);
    const before = paragraph();
    const seen = new Set<number>();
    harness.stdout.onScreen = () => { seen.add(paragraph()); };
    harness.handlers().onStreamEnd();
    harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toContain("Esc stops"));
    await pause(300);
    harness.stdout.onScreen = undefined;
    if (what === "stays where it is") expect([...seen, paragraph()].filter((row) => row !== before)).toEqual([]);
    else expect(paragraph()).toBeGreaterThan(before);
  }, 30_000);

  it("scrolls with a wheel that arrives as arrow keys, and one Up alone brings the last message back", async () => {
    const harness = await mountFullscreen(80, 24);
    const text = (): string => screen(harness.terminal).join("\n");
    harness.stdin.type("first words");
    await vi.waitFor(() => expect(messageBoxText(text())).toBe("first words"));
    harness.stdin.type("\r");
    await vi.waitFor(() => expect(harness.submitted).toEqual(["first words"]));
    harness.handlers().onStatus({ busy: false, statusLabel: "ready" });
    harness.handlers().onMessage({ id: "a1", role: "assistant", text: Array.from({ length: 40 }, (_, row) => `- line ${row}`).join("\n") });
    await vi.waitFor(() => expect(text()).toContain("line 39"));
    for (let key = 0; key < 5; key += 1) harness.stdin.type(`${ESC}[A`);
    await vi.waitFor(() => expect(text()).not.toContain("line 39"));
    await pause(300);
    expect(messageBoxText(text())).not.toBe("first words");
    harness.stdin.type(`${ESC}[A`);
    await vi.waitFor(() => expect(messageBoxText(text())).toBe("first words"));
  });

  describe("the own message at the top", () => {
    const text = (harness: Harness): string => screen(harness.terminal).join("\n");
    const first = (harness: Harness): string => screen(harness.terminal)[0]!;
    const say = (harness: Harness, id: string, role: "user" | "assistant", words: string): void => harness.handlers().onMessage({ id, role, text: words });
    const points = (name: string, count = 40): string => Array.from({ length: count }, (_, row) => `- ${name} ${row}`).join("\n");
    const mouse = (code: number, col: number, row: number, up = false): string => `${ESC}[<${code};${col};${row}${up ? "m" : "M"}`;
    const twoTurns = async (columns: number, rows: number, copied?: string[], decide?: (id: string, decision: string) => void): Promise<Harness> => {
      const harness = await mountFullscreen(columns, rows, copied, decide);
      say(harness, "u1", "user", "why is the checkout\nso slow?");
      say(harness, "a1", "assistant", points("one"));
      say(harness, "u2", "user", "and the cart?");
      say(harness, "a2", "assistant", points("two"));
      await vi.waitFor(() => expect(text(harness)).toContain("two 39"));
      return harness;
    };

    it.each([[80, 24], [60, 20], [120, 40]])("stands there while its answer is read, goes with the next one, and moves no row, in a window of %i by %i", async (columns, rows) => {
      const harness = await twoTurns(columns, rows);
      await vi.waitFor(() => expect(first(harness)).toMatch(/^ *You {2,}and the cart\?$/u));
      const seen: string[] = [];
      for (let press = 0; press < 40; press += 1) {
        const before = screen(harness.terminal);
        const top = first(harness);
        const name = !/^ *You {2,}/u.test(top) ? "none" : top.includes("and the cart?") ? "second" : top.includes("why is the checkout") ? "first" : "another";
        if (seen.at(-1) !== name) seen.push(name);
        // A message that can be seen does not stand there a second time.
        expect(text(harness).split("and the cart?").length).toBeLessThanOrEqual(2);
        harness.stdin.type(PAGE_UP);
        const isMoved = (): boolean => screen(harness.terminal).join() !== before.join();
        for (let wait = 0; wait < 20 && !isMoved(); wait += 1) await pause(25);
        if (!isMoved()) break;
      }
      expect(seen.filter((name) => name !== "none")).toEqual(["second", "first"]);
    }, 30_000);

    it("goes there with a click and with Shift+Up, on with Shift+Down, and a drag from it marks nothing", async () => {
      const copied: string[] = [];
      const harness = await twoTurns(100, 24, copied);
      await vi.waitFor(() => expect(first(harness)).toMatch(/^ *You {2,}and the cart\?$/u));
      harness.stdin.type(mouse(0, 5, 1));
      await pause(10);
      harness.stdin.type(mouse(32, 9, 6));
      await pause(10);
      harness.stdin.type(mouse(0, 9, 6, true));
      await pause(60);
      expect(first(harness)).toMatch(/^ *You .*and the cart\?/u);
      harness.stdin.type(mouse(0, 5, 1));
      await pause(10);
      harness.stdin.type(mouse(0, 5, 1, true));
      await vi.waitFor(() => expect(text(harness)).toContain("two 0"));
      expect(text(harness)).toContain("two 0");
      expect(copied).toEqual([]);
      harness.stdin.type(`${ESC}[1;2A`);
      await vi.waitFor(() => expect(text(harness)).toMatch(/^ *You {2,}why is the checkout$/mu));
      expect(text(harness)).toContain("so slow?");
      harness.stdin.type(`${ESC}[1;2B`);
      await vi.waitFor(() => expect(text(harness)).toContain("two 0"));
      harness.stdin.type(`${ESC}[1;2B`);
      await vi.waitFor(() => expect(text(harness)).toContain("two 39"));
      expect(harness.submitted).toEqual([]);
      expect(text(harness)).toContain("What should we do?"); // the keys brought nothing into the message box
    });

    it("the message one went to is lighter, and settles in a moment", async () => {
      const harness = await twoTurns(100, 24, []);
      const ground = (row: number): string => harness.terminal.buffer.active.getLine(harness.terminal.buffer.active.baseY + row)!.getCell(surfaceEdge(100) + 1)!.getBgColor().toString(16);
      const { youBand, youLanding } = rolesOf(defaultTuiTheme);
      const seen: string[] = [];
      harness.stdout.onScreen = () => { if (/^ *You {2,}and the cart\?$/u.test(first(harness))) seen.push(`#${ground(0)}`); };
      harness.stdin.type(`${ESC}[1;2A`);
      await vi.waitFor(() => expect(seen.at(-1)).toBe(youBand));
      harness.stdout.onScreen = undefined;
      expect(seen[0]).toBe(youLanding);
    });

    it("says that there is a new message when one was finished below, and a click on it goes to the end", async () => {
      const harness = await twoTurns(100, 24, []);
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      harness.handlers().onStreamDelta(`${points("three")}\n`);
      await vi.waitFor(() => expect(text(harness)).toContain("three 39"));
      harness.stdin.type(`${ESC}[1;2A`);
      await vi.waitFor(() => expect(text(harness)).not.toContain("three"));
      harness.handlers().onStreamDelta("- three 40\n- three 41\n");
      await pause(200);
      expect(text(harness), "nothing counts lines, names keys or calls it new while it only grows").not.toMatch(/New message|lines? below|newest line|Ctrl\+F|Scrolled/u);
      harness.handlers().onStreamEnd();
      harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
      await vi.waitFor(() => expect(text(harness)).toMatch(NEWS));
      const row = screen(harness.terminal).findIndex((line) => NEWS.test(line)) + 1;
      harness.stdin.type(mouse(0, 20, row));
      await pause(10);
      harness.stdin.type(mouse(0, 20, row, true));
      await vi.waitFor(() => expect(text(harness)).toContain("three 41"));
      expect(text(harness)).not.toMatch(NEWS);
    });

    it("the way back stands there without any news too, takes no row, and a click on it goes to the end", async () => {
      const harness = await twoTurns(100, 34, []);
      const boxAt = (): number => find(screen(harness.terminal));
      const before = boxAt();
      expect(text(harness)).not.toContain("↓");
      harness.stdin.type(`${ESC}[1;2A`);
      await vi.waitFor(() => expect(text(harness)).toMatch(/^ *↓ Jump to bottom \(End\) *$/mu));
      expect(boxAt()).toBe(before);
      const row = screen(harness.terminal).findIndex((line) => line.includes("↓ Jump"));
      const col = screen(harness.terminal)[row]!.indexOf("Jump") + 1;
      harness.stdin.type(mouse(0, col, row + 1));
      await pause(10);
      harness.stdin.type(mouse(0, col, row + 1, true));
      await vi.waitFor(() => expect(text(harness)).not.toContain("↓"));
      expect(boxAt()).toBe(before);
    });

    it("stands there while Omega asks, and neither the click nor the key answers", async () => {
      const decided: string[] = [];
      const harness = await twoTurns(100, 34, [], (id, decision) => { decided.push(`${id} ${decision}`); });
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      harness.handlers().onApproval({ id: "p1", command: "npm install", risk: "high", factor: "network" });
      await vi.waitFor(() => expect(text(harness)).toContain("npm install"));
      await pause(900);
      expect(first(harness)).toMatch(/^ *You .*and the cart\?/u);
      harness.stdin.type(`${ESC}[1;2A`);
      await vi.waitFor(() => expect(text(harness)).toContain("two 0"));
      expect(text(harness)).toContain("❯ No");
      harness.stdin.type(`${ESC}[1;2A`);
      await vi.waitFor(() => expect(text(harness)).toContain("one 0"));
      expect(text(harness)).toContain("❯ No");
      expect(decided).toEqual([]);
    });
  });

  describe("marking with the mouse", () => {
    const PROSE = "The session cookie is set twice, once with the wrong domain, so the browser sends the old one and the page goes back.";
    const ANSWER = `${PROSE}\n\n\`\`\`ts\nif (a) {\n  go();\n}\n\`\`\`\n\nSee src/cart.js for more.`;
    const mouse = (code: number, col: number, row: number, up = false): string => `${ESC}[<${code};${col};${row}${up ? "m" : "M"}`;
    /** The place of `text` on the screen, counted from 1. */
    const find = (harness: Harness, text: string): { readonly col: number; readonly row: number } => {
      const rows = screen(harness.terminal);
      const row = rows.findIndex((line) => line.includes(text));
      expect(row, `${text}\n${rows.join("\n")}`).toBeGreaterThanOrEqual(0);
      return { row: row + 1, col: rows[row]!.indexOf(text) + 1 };
    };
    const reversed = (harness: Harness): string => {
      const buffer = harness.terminal.buffer.active;
      return Array.from({ length: harness.terminal.rows }, (_, y) => {
        const line = buffer.getLine(buffer.baseY + y)!;
        return Array.from({ length: harness.terminal.cols }, (_unused, x) => line.getCell(x)!).filter((cell) => cell.isInverse() !== 0).map((cell) => cell.getChars()).join("");
      }).filter((row) => row !== "").join("\n");
    };
    async function send(harness: Harness, ...events: string[]): Promise<void> {
      for (const event of events) { harness.stdin.type(event); await pause(15); }
      await pause(60);
    }
    async function answered(copied: string[], text = ANSWER, rows = 30, end = "for more.", decide?: (id: string, decision: string) => void): Promise<Harness> {
      const harness = await mountFullscreen(80, rows, copied, decide);
      harness.handlers().onMessage({ id: "u1", role: "user", text: "why?" });
      harness.handlers().onMessage({ id: "a1", role: "assistant", text });
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain(end), { timeout: 10_000 });
      await pause(60);
      return harness;
    }

    it("a drag shows what it marks, letting go copies it without the breaks of the window, and says so", async () => {
      const copied: string[] = [];
      const harness = await answered(copied);
      const from = find(harness, "session");
      const to = find(harness, "goes back.");
      expect(to.row).toBeGreaterThan(from.row);
      await send(harness, mouse(0, from.col, from.row), mouse(32, from.col + 4, from.row), mouse(32, to.col + 3, to.row));
      expect(reversed(harness).startsWith("session cookie"), reversed(harness)).toBe(true);
      expect(copied).toEqual([]);
      const before = screen(harness.terminal).at(-1)!;
      await send(harness, mouse(0, to.col + 3, to.row, true));
      expect(copied).toEqual([PROSE.slice(PROSE.indexOf("session"), PROSE.indexOf(" back."))]);
      const rows = screen(harness.terminal);
      expect(rows.at(-1), "below the message box, over no text").toMatch(/\S · Copied(?: |$)/u);
      expect(rows.filter((row) => row.includes("Copied"))).toHaveLength(1);
      const [first, last] = [/^ *\S+/u.exec(before)![0], before.trimEnd().split(/ {2,}| \u00B7 /u).at(-1)!];
      expect([rows.at(-1)!.startsWith(first), rows.at(-1)!.trimEnd().endsWith(last)], `${before}\n${rows.at(-1)}`).toEqual([true, true]);
      // The next key takes the mark away and is an ordinary key.
      await send(harness, "x");
      expect(reversed(harness)).not.toContain("session");
      expect(screen(harness.terminal).join("\n")).toMatch(/^[ │]*x/mu);
    });

    it("the first mark says once how the terminal itself marks", async () => {
      const copied: string[] = [];
      // The hint is longer than the free room between the two ends of the row in a window of 80 columns: there the short word comes.
      const harness = await mountFullscreen(140, 30, copied);
      harness.handlers().onMessage({ id: "a1", role: "assistant", text: ANSWER });
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("for more."));
      await pause(60);
      const { col, row } = find(harness, "session");
      const mark = async (): Promise<string> => {
        await send(harness, mouse(0, col, row), mouse(32, col + 4, row), mouse(0, col + 4, row, true));
        return screen(harness.terminal).at(-1)!;
      };
      expect(await mark()).toMatch(/\S · Copied · Shift\+drag marks with the terminal/u);
      const second = await mark();
      expect(second).toMatch(/\S · Copied(?: |$)/u);
      expect(second).not.toContain("drag");
      expect(copied).toHaveLength(2);
    });

    it("two clicks take a word or a path, three the whole line, and a single click nothing", async () => {
      const copied: string[] = [];
      const harness = await answered(copied);
      const path = find(harness, "cart.js");
      await send(harness, mouse(0, path.col, path.row), mouse(0, path.col, path.row, true));
      expect(copied).toEqual([]);
      await send(harness, mouse(0, path.col, path.row), mouse(0, path.col, path.row, true));
      expect(copied).toEqual(["src/cart.js"]);
      await pause(450);
      const prose = find(harness, "cookie");
      for (let click = 0; click < 3; click += 1) { harness.stdin.type(mouse(0, prose.col, prose.row)); await pause(10); harness.stdin.type(mouse(0, prose.col, prose.row, true)); await pause(10); }
      expect(copied.at(-1)).toBe(PROSE);
    });

    it("code is copied as it was written", async () => {
      const copied: string[] = [];
      const harness = await answered(copied);
      const from = find(harness, "if (a) {");
      const to = find(harness, "}");
      await send(harness, mouse(0, from.col, from.row), mouse(32, to.col, to.row), mouse(0, to.col, to.row, true));
      expect(copied).toEqual(["if (a) {\n  go();\n}"]);
    });

    it("a line of code that goes on in more rows, set in, is copied as one line", async () => {
      const copied: string[] = [];
      const command = `curl -sS -X POST localhost:4000/prices -H 'content-type: application/json' -d '{"ids": ["mug-01", "tea-12"], "currency": "EUR"}'`;
      const harness = await answered(copied, `Run this:\n\n\`\`\`bash\n${command}\nnpm test\n\`\`\`\n\nThat is all.`, 30, "That is all.");
      const from = find(harness, "curl");
      const to = find(harness, "npm test");
      expect(to.row - from.row, "it takes more rows").toBeGreaterThan(1);
      await send(harness, mouse(0, from.col, from.row), mouse(32, to.col + 7, to.row), mouse(0, to.col + 7, to.row, true));
      expect(copied).toEqual([`${command}\nnpm test`]);
    });

    it("held beyond the window the chat scrolls along, and everything between is copied", async () => {
      const copied: string[] = [];
      const lines = Array.from({ length: 60 }, (_, i) => `- point ${i}`).join("\n");
      const harness = await answered(copied, lines, 24, "point 59");
      const from = find(harness, "point 59");
      await send(harness, mouse(0, from.col + 7, from.row), mouse(32, 5, 3), mouse(32, 5, 1));
      await pause(1500);
      await send(harness, mouse(0, 5, 1, true));
      const text = copied.at(-1) ?? "";
      expect(text.split("\n").length, text).toBeGreaterThan(24);
      expect(text.endsWith("point 58\n• point 59")).toBe(true);
    });

    /** Marks `word` with the button held, and gives everything that was shown as marked from then on. */
    async function hold(harness: Harness, word: string): Promise<{ readonly shown: Set<string>; readonly letGo: () => Promise<void> }> {
      const { col, row } = find(harness, word);
      const end = col + word.length - 1;
      harness.stdin.type(mouse(0, col, row));
      harness.stdin.type(mouse(32, end, row));
      await vi.waitFor(() => expect(reversed(harness)).toBe(word));
      const shown = new Set<string>();
      harness.stdout.onScreen = () => { shown.add(reversed(harness)); };
      return { shown, letGo: async () => { harness.stdout.onScreen = undefined; await send(harness, mouse(0, end, row, true)); } };
    }
    /** The question and the row about the work are drawn: what stands above them stays where it is. */
    const askedAndDrawn = async (harness: Harness, words: string): Promise<void> => {
      await ask(harness, words);
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(new RegExp(`${words}[^]*◆ \\S.* · Esc stops`, "u")));
    };

    it("the mark stays on its words while an answer arrives, and the chat follows again when the button is up", async () => {
      const copied: string[] = [];
      const harness = await answered(copied);
      await askedAndDrawn(harness, "go on");
      const before = screen(harness.terminal);
      const { shown, letGo } = await hold(harness, "domain");
      for (let i = 0; i < 20; i += 1) { harness.handlers().onStreamDelta(`paragraph ${i} of the answer\n\n`); await pause(5); }
      await pause(150);
      expect([...shown].filter((words) => words !== "domain")).toEqual([]);
      // Nothing comes over the text while the button is held, neither from above nor from below.
      expect(screen(harness.terminal).slice(0, 8)).toEqual(before.slice(0, 8));
      expect(screen(harness.terminal).join("\n")).not.toMatch(NEWS);
      await letGo();
      expect(copied).toEqual(["domain"]);
      await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(19)); // it follows again
    });

    it("the mark stays on its words when the answer that is written gets another form above them", async () => {
      const wide = "a fairly long argument that makes this line wider than the window, so that it is cut first and broken later";
      const forms = {
        "a code block that is finished": ["```ts\n" + Array.from({ length: 4 }, (_, i) => `const value${i} = compute("${wide}");\n`).join("") + "const target = 1; // here\n", "const more = 2;\n```\n\nThat was it.\n\n"],
        "a code block that is finished with the whole answer": ["```ts\n" + Array.from({ length: 4 }, (_, i) => `const value${i} = compute("${wide}");\n`).join("") + "const target = 1; // here\n", ""],
        "signs that go": [`Here **${wide} and the target stands behind it, `, "and it is** bold no more.\n\nThat was it.\n\n"],
      };
      for (const [name, [first, second]] of Object.entries(forms)) {
        const copied: string[] = [];
        const harness = await answered(copied);
        await askedAndDrawn(harness, "go on");
        harness.handlers().onStreamDelta(first!);
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("target"));
        await pause(100);
        const { shown, letGo } = await hold(harness, "target");
        const { row } = find(harness, "target");
        if (second === "") {
          harness.handlers().onStreamEnd();
          harness.handlers().onMessage({ id: "done", role: "assistant", text: `${first}\`\`\`\n` });
          harness.handlers().onStreamDelta("And this comes after it.\n\n");
        } else harness.handlers().onStreamDelta(second!);
        for (let i = 0; i < 6; i += 1) { harness.handlers().onStreamDelta(`paragraph ${i} of the answer\n\n`); await pause(30); }
        await pause(150);
        expect([...shown].filter((words) => words !== "target"), name).toEqual([]);
        expect(find(harness, "target").row, `${name}: it stands where it stood`).toBe(row);
        await letGo();
        expect(copied, name).toEqual(["target"]);
      }
    }, 30_000);

    it("a function that was marked to its last brace is copied whole when its code block is finished", async () => {
      const code = "export function total(items) {\n  if (items.length > 0) {\n    return items.reduce((sum, item) => sum + item.price, 0);\n  }\n}";
      const first = `\`\`\`ts\nconst wide = compute("a fairly long argument that makes this line wider than the window, so that it is cut first");\n${code}\n`;
      for (const isHeld of [true, false]) {
        const copied: string[] = [];
        const harness = await answered(copied);
        await askedAndDrawn(harness, "go on");
        harness.handlers().onStreamDelta(first);
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("item.price"));
        await pause(100);
        const from = find(harness, "export function");
        const last = { col: from.col, row: from.row + 4 };
        await send(harness, mouse(0, from.col, from.row), mouse(32, from.col + 3, from.row + 2), mouse(32, last.col, last.row));
        if (!isHeld) await send(harness, mouse(0, last.col, last.row, true));
        harness.handlers().onStreamDelta("```\n\nThat was it.\n\n");
        for (let i = 0; i < 3; i += 1) { harness.handlers().onStreamDelta(`paragraph ${i} of the answer\n\n`); await pause(30); }
        await pause(200);
        if (isHeld) {
          expect(find(harness, "export function").row, "it stands where it stood").toBe(from.row);
          await send(harness, mouse(0, last.col, last.row, true));
          expect(copied).toEqual([code]);
        } else {
          await send(harness, String.fromCharCode(3));
          expect(copied, "the same with Ctrl+C").toEqual([code, code]);
        }
      }
    }, 30_000);

    it("while the pointer rests with the button down the scroll bar says that the answer goes on, and it goes with the next movement", async () => {
      const copied: string[] = [];
      const harness = await answered(copied);
      await askedAndDrawn(harness, "go on");
      harness.handlers().onStreamDelta(paragraphs(40));
      await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(39));
      await pause(100);
      const text = (): string => screen(harness.terminal).join("\n");
      const last = Math.max(...shownParagraphs(harness).filter((one) => one !== 39));
      const word = `paragraph ${last}`;
      const { shown, letGo } = await hold(harness, word);
      const { row, col } = find(harness, word);
      const before = screen(harness.terminal).slice(0, row);
      for (let i = 0; i < 12; i += 1) { harness.handlers().onStreamDelta(`more ${i}\n\n`); await pause(20); }
      await vi.waitFor(() => expect(hasBar(harness.terminal)).toBe(true), { timeout: 10_000 });
      expect(screen(harness.terminal).slice(0, row - 1), "nothing has moved").toEqual(before.slice(0, row - 1));
      harness.stdin.type(mouse(32, col + word.length - 2, row));
      await vi.waitFor(() => expect(hasBar(harness.terminal)).toBe(false));
      expect(screen(harness.terminal).slice(0, row)).toEqual(before);
      harness.stdin.type(mouse(32, col + word.length - 1, row));
      await vi.waitFor(() => expect(reversed(harness)).toBe(word));
      expect([...shown].filter((words) => words !== word && words !== "" && words !== word.slice(0, -1))).toEqual([]);
      await letGo();
      expect(copied).toEqual([word]);
      await vi.waitFor(() => expect(text()).toContain("more 11"));
    }, 30_000);

    it("who has marked words and reads elsewhere reads on there when these words move", async () => {
      const wide = "a fairly long argument that makes this line wider than the window, so that it is cut first and broken later";
      const copied: string[] = [];
      const harness = await answered(copied);
      await askedAndDrawn(harness, "go on");
      const lines = (count: number, line: (i: number) => string): string => Array.from({ length: count }, (_, i) => line(i)).join("");
      harness.handlers().onStreamDelta(`${lines(20, (i) => `paragraph ${i} of the answer\n\n`)}\`\`\`ts\n${lines(12, (i) => `const value${i} = compute("${wide}");\n`)}const target = 1; // here\n`);
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("target"));
      await pause(100);
      const { letGo } = await hold(harness, "target");
      await letGo();
      expect(copied).toEqual(["target"]);
      for (let i = 0; i < 100 && !screen(harness.terminal).slice(3, 8).join("\n").includes("paragraph 8 "); i += 1) await send(harness, mouse(64, 5, 5));
      const before = screen(harness.terminal).slice(1, 9);
      expect(before.join("\n")).toContain("paragraph 8 ");
      harness.handlers().onStreamDelta("const more = 2;\n```\n\nThat was it.\n\n");
      await pause(250);
      expect(screen(harness.terminal).slice(1, 9)).toEqual(before);
      // The mark is still on its words further down.
      for (let i = 0; i < 120 && !screen(harness.terminal).join("\n").includes("target"); i += 1) await send(harness, mouse(65, 5, 5));
      await vi.waitFor(() => expect(reversed(harness)).toBe("target"));
    }, 30_000);

    it("words that leave the chat are not shown as marked any more, and what was marked is copied", async () => {
      const copied: string[] = [];
      const harness = await answered(copied);
      await askedAndDrawn(harness, "go on");
      harness.handlers().onStreamDelta("I look at the target first.\n");
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("target"));
      await pause(100);
      const { shown, letGo } = await hold(harness, "target");
      harness.handlers().onStreamEnd();
      harness.handlers().onMessage({ id: "a2", role: "assistant", text: "Something else stands here now.\n\nAnd more of it." });
      await pause(200);
      expect([...shown].filter((words) => words !== "target" && words !== "")).toEqual([]);
      await letGo();
      expect(copied).toEqual(["target"]);
    });

    it("Ctrl+C copies what is marked on the screen, and stops and arms nothing", async () => {
      const copied: string[] = [];
      const harness = await answered(copied);
      const word = find(harness, "domain");
      await send(harness, mouse(0, word.col, word.row), mouse(32, word.col + 5, word.row), mouse(0, word.col + 5, word.row, true));
      await send(harness, String.fromCharCode(3));
      expect(copied).toEqual(["domain", "domain"]);
      expect(reversed(harness)).not.toContain("domain");
      expect(screen(harness.terminal).join("\n")).not.toMatch(/again leaves|Stopped/iu);
    });

    it("a button that never comes up does not let the chat run on: a key, the wheel or a list that opens ends it", async () => {
      const lines = Array.from({ length: 300 }, (_, i) => `- point ${i}`).join("\n");
      const firstPoint = (harness: Harness): number => Number(/point (\d+)/u.exec(screen(harness.terminal).join("\n"))![1]);
      for (const end of ["x", mouse(65, 5, 5), "/"]) {
        const harness = await answered([], lines, 24, "point 299");
        const from = find(harness, "point 299");
        await send(harness, mouse(0, from.col, from.row), mouse(32, 5, 5), mouse(32, 5, 1));
        await vi.waitFor(() => expect(firstPoint(harness)).toBeLessThan(277), { timeout: 5_000 });
        await send(harness, end);
        // It stands still, and long before its first point: a chat that ran on would do so only there.
        await vi.waitFor(async () => {
          const place = firstPoint(harness);
          await pause(500);
          expect(firstPoint(harness), `after ${JSON.stringify(end)}`).toBe(place);
        }, { timeout: 5_000 });
        expect(firstPoint(harness), `after ${JSON.stringify(end)}`).toBeGreaterThan(100);
      }
    }, 30_000);

    it("Ctrl+C stops the work when what was marked is no longer on the screen", async () => {
      const copied: string[] = [];
      const harness = await answered(copied);
      const interrupted = vi.spyOn(harness.controller, "interrupt");
      const word = find(harness, "domain");
      await send(harness, mouse(0, word.col, word.row), mouse(32, word.col + 5, word.row), mouse(0, word.col + 5, word.row, true));
      expect(copied).toEqual(["domain"]);
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      harness.handlers().onStreamDelta(paragraphs(60));
      await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(59));
      await send(harness, String.fromCharCode(3));
      expect(copied).toEqual(["domain"]);
      await vi.waitFor(() => expect(interrupted).toHaveBeenCalled());
    });

    it("while Omega asks, a wheel that arrives as arrow keys moves the chat, and one arrow the mark", async () => {
      const decided: string[] = [];
      const harness = await mountFullscreen(110, 40, undefined, (id, decision) => { decided.push(`${id} ${decision}`); });
      const text = (): string => screen(harness.terminal).join("\n");
      harness.handlers().onMessage({ id: "a1", role: "assistant", text: Array.from({ length: 60 }, (_, i) => `- point ${i}`).join("\n") });
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      harness.handlers().onApproval({ id: "p1", command: "npm install", risk: "high", factor: "network" });
      await vi.waitFor(() => expect(text()).toContain("npm install"));
      await pause(900); // the card takes keys only after it could be read
      expect(text()).toContain("❯ No");
      expect(text()).toContain("point 59");
      for (let key = 0; key < 6; key += 1) harness.stdin.type(`${ESC}[A`);
      await vi.waitFor(() => expect(text()).not.toContain("point 59"));
      expect(text()).toContain("❯ No");
      await pause(300);
      harness.stdin.type(`${ESC}[A`);
      await vi.waitFor(() => expect(text()).not.toContain("❯ No"));
      expect(decided).toEqual([]);
    });

    it.each([[64], [65]])("a swipe (%i) that goes on while Omega asks is no text, answers nothing and moves no mark", async (button) => {
      const decided: string[] = [];
      const lines = Array.from({ length: 60 }, (_, i) => `- point ${i}`).join("\n");
      const harness = await answered([], lines, 40, "point 59", (id, decision) => { decided.push(`${id} ${decision}`); });
      const text = (): string => screen(harness.terminal).join("\n");
      const swipe = async (count: number): Promise<void> => { for (let at = 0; at < count; at += 1) { harness.stdin.type(mouse(button, 10, 5)); await pause(4); } };
      await swipe(10);
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      harness.handlers().onApproval({ id: "p1", command: "npm install", risk: "high", factor: "network" });
      await swipe(60);
      await vi.waitFor(() => expect(text()).toContain("npm install"));
      await swipe(60);
      expect(text()).toContain("❯ No");
      harness.handlers().onApprovalResolved?.("p1");
      await vi.waitFor(() => expect(text()).not.toContain("❯ No"));
      expect(decided).toEqual([]);
      expect(text()).not.toMatch(/<6[45];|\[<|;10;5/u);
    }, 20_000);

    it("no piece of a wheel report that was cut between two reads stands in the message box, and the report still counts", async () => {
      const lines = Array.from({ length: 200 }, (_, i) => `- point ${i}`).join("\n");
      const harness = await answered([], lines, 30, "point 199");
      const report = mouse(64, 60, 20);
      const box = (): string => screen(harness.terminal).slice(-4).join("\n"); // the box and the row below it
      const before = box();
      for (const wait of [1, 15, 60]) for (let cut = 1; cut < report.length; cut += 1) {
        for (const piece of [report.slice(0, cut), report.slice(cut)]) { harness.stdin.type(piece); await pause(wait); }
        // An escape sign that comes alone so long before the rest is a key: it goes to the newest line, and that holds until the wheel rests.
        await pause(cut === 1 && wait === 60 ? 560 : 20);
        expect(box().replace(/ · Down: more/u, ""), `cut behind ${JSON.stringify(report.slice(0, cut))}, ${wait} ms`).toBe(before.replace(/ · Down: more/u, ""));
      }
      expect(screen(harness.terminal).join("\n")).not.toContain("point 199");
      expect(harness.submitted).toEqual([]);
      harness.stdin.type("x");
      await vi.waitFor(() => expect(box()).toMatch(/❯ x|│ {2}x|\bx\b/u));
    }, 30_000);

    it("one report moves what the terminal calls one, many at once their sum, and End goes to the newest line whatever the wheel still had", async () => {
      const lines = Array.from({ length: 200 }, (_, i) => `- point ${i}`).join("\n");
      const harness = await answered([], lines, 30, "point 199");
      const one = usualRows({}, process.platform, onlyWheelsHere);
      await send(harness, mouse(64, 10, 5));
      const first = (): number => Number(/point (\d+)/u.exec(screen(harness.terminal).slice(4).join("\n"))![1]);
      for (const count of [1, 1, 3]) {
        await pause(300);
        const at = first();
        harness.stdin.type(mouse(64, 10, 5).repeat(count));
        await pause(200);
        expect(at - first(), `${count} together`).toBe(count * one);
      }
      harness.stdin.type(mouse(64, 10, 5).repeat(12));
      harness.stdin.type(`${ESC}[F`);
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("point 199"));
      await pause(100);
      expect(screen(harness.terminal).join("\n")).toContain("point 199");
    });

    it.each([["End", `${ESC}[F`], ["Esc", ESC], ["a message that is sent", "\r"], ["Enter in the empty box", "\r"]])("%s in the middle of a swipe goes to the newest line, and what the swipe still sends moves nothing", async (what, key) => {
      const lines = Array.from({ length: 200 }, (_, i) => `- point ${i}`).join("\n");
      const harness = await answered([], lines, 30, "point 199");
      const text = (): string => screen(harness.terminal).join("\n");
      const swipe = async (count: number, gap: number): Promise<void> => { for (let at = 0; at < count; at += 1) { harness.stdin.type(mouse(64, 10, 5)); await pause(gap); } };
      if (what.startsWith("a message")) { harness.stdin.type("next one"); await pause(60); }
      await swipe(20, 8);
      await vi.waitFor(() => expect(text()).not.toContain("point 199"));
      harness.stdin.type(key);
      await pause(8);
      await swipe(20, 8);
      for (const gap of [12, 16, 22, 30, 40]) await swipe(3, gap);
      for (const gap of [70, 100, 150, 240, 120]) await swipe(1, gap);
      expect(text()).toContain("point 199");
      expect(hasBar(harness.terminal)).toBe(false);
      expect(harness.submitted).toEqual(what.startsWith("a message") ? ["next one"] : []);
      await pause(200);
      await swipe(5, 17);
      await vi.waitFor(() => expect(text(), "a new swipe moves the chat again").not.toContain("point 199"));
    });

    it("while Omega asks, the wheel moves the chat, marking works there, and nothing of it answers the card", async () => {
      const copied: string[] = [];
      const decided: string[] = [];
      const lines = Array.from({ length: 60 }, (_, i) => `- point ${i}`).join("\n");
      const harness = await answered(copied, lines, 40, "point 59", (id, decision) => { decided.push(`${id} ${decision}`); });
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      harness.handlers().onApproval({ id: "p1", command: "npm install", risk: "high", factor: "network" });
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("npm install"));
      await pause(900); // the card takes keys only after it could be read
      // From its title on, with the row it stands in: nothing may push it either.
      const card = (): string => {
        const { row } = find(harness, "Omega wants");
        return [`row ${row}`, ...screen(harness.terminal).slice(row - 1, -1).map((line) => line.replace(/waiting \d+s/u, "").replace(/\s+║$/u, "║").trimEnd())].join("\n");
      };
      const before = card();
      await send(harness, mouse(64, 10, 5), mouse(64, 10, 5), mouse(64, 10, 38), mouse(65, 10, 38));
      expect(screen(harness.terminal).join("\n")).not.toContain("point 59");
      expect(card(), "the wheel moved something in the card").toBe(before);
      // The card is the newest thing and says so itself.
      expect(screen(harness.terminal).join("\n")).not.toMatch(NEWS);
      const point = /point \d+/u.exec(screen(harness.terminal).join("\n"))![0];
      const from = find(harness, point);
      await send(harness, mouse(0, from.col, from.row), mouse(32, from.col + point.length - 1, from.row), mouse(0, from.col + point.length - 1, from.row, true));
      expect(copied).toEqual([point]);
      // Two clicks into every row from the title down, choices included.
      for (let row = find(harness, "Omega wants").row; row <= 40; row += 1) {
        for (const up of [false, true, false, true]) { harness.stdin.type(mouse(0, 8, row, up)); await pause(5); }
      }
      await pause(60);
      expect(decided).toEqual([]);
      expect(card()).toBe(before);
    });
  });

  describe("finding words", () => {
    const CTRL_F = String.fromCharCode(6);
    const text = (harness: Harness): string => screen(harness.terminal).join("\n");
    const inverse = (harness: Harness): string => {
      const buffer = harness.terminal.buffer.active;
      return Array.from({ length: harness.terminal.rows }, (_, y) => Array.from({ length: harness.terminal.cols }, (_unused, x) => buffer.getLine(buffer.baseY + y)!.getCell(x)!)
        .filter((cell) => cell.isInverse() !== 0).map((cell) => cell.getChars()).join("")).join("");
    };
    async function longChat(decide?: (id: string, decision: string) => void): Promise<Harness> {
      const harness = await mountFullscreen(80, 30, undefined, decide);
      harness.handlers().onMessage({ id: "u0", role: "user", text: "Where do pears grow?" });
      for (let i = 0; i < 40; i += 1) harness.handlers().onMessage({ id: `a${i}`, role: "assistant", text: `part ${i}\n\n${paragraphs(6)}` });
      harness.handlers().onMessage({ id: "last", role: "assistant", text: "The **session** cookie is set twice." });
      await vi.waitFor(() => expect(text(harness)).toContain("set twice"));
      await pause(60);
      return harness;
    }

    it("Ctrl+F takes the place of the message box, marks the nearest words further up, and Esc stays there with the message kept", async () => {
      const harness = await longChat();
      harness.stdin.type("half a sentence");
      await vi.waitFor(() => expect(text(harness)).toContain("half a sentence"));
      const below = screen(harness.terminal).slice(-1); // what Omega may do, and where one works
      harness.stdin.type(CTRL_F);
      await vi.waitFor(() => expect(text(harness)).toContain("Find in this chat:"));
      expect(screen(harness.terminal).slice(-1)).toEqual(below);
      harness.stdin.type("SESSION COOKIE");
      await vi.waitFor(() => expect(inverse(harness)).toBe("session cookie"));
      harness.stdin.type(String.fromCharCode(21)); // Ctrl+U
      harness.stdin.type("pears");
      await vi.waitFor(() => expect(inverse(harness)).toBe("pears"));
      expect(text(harness)).toContain("Where do pears grow?");
      harness.stdin.type(`${ESC}[A`);
      await vi.waitFor(() => expect(text(harness)).toContain("The only place · Esc stays here"));
      harness.stdin.type(ESC);
      await vi.waitFor(() => expect(text(harness)).not.toContain("Find in this chat:"));
      await pause(60);
      expect(text(harness)).toContain("Where do pears grow?");
      expect(messageBoxText(text(harness))).toBe("half a sentence");
      expect(inverse(harness)).toBe("");
      expect(harness.submitted).toEqual([]);
    }, 30_000);

    it("the found words stay shown when the answer that is written gets another form above them, and when it is finished with one", async () => {
      const wide = "a fairly long argument that makes this line wider than the window, so that it is cut first and broken later";
      const first = `\`\`\`ts\n${Array.from({ length: 4 }, (_, i) => `const value${i} = compute("${wide}");\n`).join("")}const target = 1; // here\n`;
      const second = "const more = 2;\n```\n\nThat was it.\n\n";
      for (const isFinished of [false, true]) {
        const harness = await longChat();
        harness.handlers().onStatus({ busy: true, statusLabel: "working" });
        harness.handlers().onStreamDelta(first);
        await vi.waitFor(() => expect(text(harness)).toContain("target"));
        harness.stdin.type(CTRL_F);
        await vi.waitFor(() => expect(text(harness)).toContain("Find in this chat:"));
        harness.stdin.type("target");
        await vi.waitFor(() => expect(inverse(harness)).toBe("target"));
        if (isFinished) {
          harness.handlers().onStreamEnd();
          harness.handlers().onMessage({ id: "done", role: "assistant", text: first + second });
        } else harness.handlers().onStreamDelta(second);
        await vi.waitFor(() => expect(text(harness)).toContain("broken later"));
        await pause(200);
        expect(inverse(harness), `${isFinished ? "finished" : "written on"}\n${text(harness)}`).toBe("target");
      }
    }, 30_000);

    it("says when there is nothing, and Esc goes back to where one read", async () => {
      const harness = await longChat();
      const before = screen(harness.terminal);
      harness.stdin.type(CTRL_F);
      await vi.waitFor(() => expect(text(harness)).toContain("Find in this chat:"));
      harness.stdin.type("no such words");
      await vi.waitFor(() => expect(text(harness)).toContain("Not found"));
      harness.stdin.type(ESC);
      await vi.waitFor(() => expect(screen(harness.terminal)).toEqual(before));
    }, 30_000);

    it("does not stop the answer with its Esc, and a question that comes meanwhile waits behind it", async () => {
      const decided: string[] = [];
      const harness = await longChat((id, decision) => { decided.push(`${id} ${decision}`); });
      const interrupted = vi.spyOn(harness.controller, "interrupt");
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      await vi.waitFor(() => expect(text(harness)).toMatch(/◆ .* · Esc stops/u));
      harness.stdin.type(CTRL_F);
      await vi.waitFor(() => expect(text(harness)).toContain("Find in this chat:"));
      // What Omega does stays on the screen; Esc closes the search there and stops nothing.
      await vi.waitFor(() => expect(text(harness)).toMatch(/^ *◆ Waiting for \S+(?: · \d+s)?$/mu));
      expect(text(harness)).not.toContain("Esc stops");
      harness.stdin.type("pears");
      await vi.waitFor(() => expect(inverse(harness)).toBe("pears"));
      harness.handlers().onApproval({ id: "p1", command: "npm install", risk: "high", factor: "network" });
      await vi.waitFor(() => expect(text(harness)).toMatch(/waiting: npm install/u));
      await pause(1800);
      for (const key of [" grow", "\r", "\r"]) { harness.stdin.type(key); await pause(60); }
      expect(text(harness)).toContain("Find in this chat: pears grow");
      expect(decided).toEqual([]);
      harness.stdin.type(ESC);
      await vi.waitFor(() => expect(text(harness)).not.toContain("Find in this chat:"));
      expect(text(harness)).toContain("npm install");
      await pause(1700);
      harness.stdin.type("\r"); // the first press of a real answer counts
      await vi.waitFor(() => expect(decided, text(harness)).toHaveLength(1));
      expect(interrupted).not.toHaveBeenCalled();
    }, 30_000);

    it.each([
      ["typed", ["\u0006", "pears", "\r"]],
      ["typed on a slow line, all in one read", ["\u0006pears\r"]],
      ["pasted", ["\u0006", `${ESC}[200~pears${ESC}[201~`, "\r"]],
    ])("opens at a question, which waits behind it and hears no key of the search: %s", async (_how, keys) => {
      const decided: string[] = [];
      const harness = await longChat((id, decision) => { decided.push(`${id} ${decision}`); });
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      harness.handlers().onApproval({ id: "p1", command: "npm install", risk: "high", factor: "network" });
      await vi.waitFor(() => expect(text(harness)).toContain("npm install"));
      await pause(1200);
      for (const key of keys) harness.stdin.type(key);
      await vi.waitFor(() => expect(inverse(harness)).toBe("pears"));
      expect(text(harness)).toMatch(/waiting: npm install/u);
      for (const key of ["y", "1", "a", "n", "\r"]) { harness.stdin.type(key); await pause(60); }
      await vi.waitFor(() => expect(text(harness)).toContain("Not found"));
      // Two quick Esc and an Enter: all of them were meant for the search.
      harness.stdin.type(ESC);
      await vi.waitFor(() => expect(text(harness)).not.toContain("Find in this chat:"));
      harness.stdin.type(ESC);
      harness.stdin.type("\r");
      await pause(300);
      expect(decided, text(harness)).toEqual([]);
      expect(text(harness)).toContain("npm install");
      expect(text(harness)).not.toContain("pears\n");
      await pause(1700);
      harness.stdin.type("\r");
      await vi.waitFor(() => expect(decided, text(harness)).toHaveLength(1));
    }, 30_000);

    it.each([
      ["Ctrl+F and the word", ["\u0006pears"]],
      ["Ctrl+F, then the word before the search is drawn", ["\u0006", "pears"]],
      ["Esc and Ctrl+F", [`${ESC}\u0006`, "pears"]],
    ])("finds what came in one read with the key, on a slow line: %s", async (_how, keys) => {
      const harness = await longChat();
      for (const key of keys) harness.stdin.type(key);
      await vi.waitFor(() => expect(inverse(harness)).toBe("pears"));
      expect(text(harness)).toContain("Find in this chat: pears");
      expect(text(harness)).toContain("The only place");
    });

    it("opens with /find, also with the words behind it", async () => {
      const harness = await mountFullscreen(80, 24);
      const text = (): string => screen(harness.terminal).join("\n");
      harness.handlers().onMessage({ id: "a1", role: "assistant", text: "a discount of ten percent" });
      for (const [line, shown] of [["/find", "Type what you look for"], ["/find discount", "The only place"]] as const) {
        harness.stdin.type(line);
        await pause(120);
        harness.stdin.type(ESC);
        await pause(120);
        harness.stdin.type("\r");
        await vi.waitFor(() => expect(text()).toContain("Find in this chat:"));
        await vi.waitFor(() => expect(text()).toContain(shown));
        harness.stdin.type(ESC);
        await vi.waitFor(() => expect(text()).not.toContain("Find in this chat:"));
      }
      expect(harness.submitted).toEqual([]);
    });

    it("is in the list under the message, and in the ordinary chat it opens in the reader of the whole chat", async () => {
      const harness = await longChat();
      harness.stdin.type(`${ESC}[B`);
      await vi.waitFor(() => expect(text(harness)).toContain("Find words in this chat"));
      const ordinary = await mountFullscreen(80, 30, undefined, undefined, false);
      ordinary.handlers().onMessage({ id: "u0", role: "user", text: "Where do pears grow?" });
      await vi.waitFor(() => expect(text(ordinary)).toContain("pears grow"));
      ordinary.stdin.type(`${CTRL_F}pea`); // typed on at once: nothing of it goes to the message
      await vi.waitFor(() => expect(text(ordinary)).toContain("Find in this chat: pea▏ · 1 of 1"));
      ordinary.stdin.type(ESC);
      await vi.waitFor(() => expect(text(ordinary)).not.toContain("Find in this chat:"));
      expect(text(ordinary)).toMatch(/What should we do\?/u);
      ordinary.stdin.type(`${ESC}[B`);
      await vi.waitFor(() => expect(text(ordinary)).toContain("Find words in this chat"));
    }, 30_000);
  });

  describe("/scroll-speed", () => {
    const POINTS = Array.from({ length: 90 }, (_, i) => `- point ${i}`).join("\n");
    const mouse = (button: number, col: number, row: number): string => `${ESC}[<${button};${col};${row}M`;
    const text = (harness: Harness): string => screen(harness.terminal).join("\n");
    /** So many points stand below the window, each a row. */
    const below = (harness: Harness): number => 89 - Math.max(...[...text(harness).matchAll(/point (\d+)/gu)].map(([, point]) => Number(point)));
    async function command(harness: Harness, line: string): Promise<void> {
      harness.stdin.type(line);
      await vi.waitFor(() => expect(text(harness)).toContain(line));
      harness.stdin.type(ESC);
      await pause(120);
      harness.stdin.type("\r");
    }
    const chat = async (): Promise<Harness> => {
      const harness = await mountFullscreen(100, 44, []);
      harness.handlers().onMessage({ id: "a1", role: "assistant", text: POINTS });
      await vi.waitFor(() => expect(text(harness)).toContain("point 89"));
      return harness;
    };
    /** The wheel has to rest before it counts again behind a key that set the place (wheel-step.ts); longer than there, for a busy machine. */
    const wheelRests = (): Promise<void> => pause(500);
    /** The empty rows below the last point are the first that the wheel goes over. */
    const leaveEnd = async (harness: Harness): Promise<void> => {
      for (let turns = 0; turns < 20 && below(harness) === 0; turns += 1) { harness.stdin.type(mouse(64, 10, 5)); await pause(150); }
      expect(below(harness)).toBeGreaterThan(0);
    };
    const oneReport = async (harness: Harness): Promise<number> => {
      const was = below(harness);
      harness.stdin.type(mouse(64, 10, 5));
      await vi.waitFor(() => expect(below(harness)).toBeGreaterThan(was));
      return below(harness) - was;
    };

    it("opens a list in which the wheel can be tried, and what is chosen counts at once", async () => {
      const harness = await chat();
      const usual = usualRows({}, process.platform, onlyWheelsHere);
      await command(harness, "/scroll-speed");
      await vi.waitFor(() => expect(text(harness)).toContain("Turn the wheel"));
      expect(text(harness)).toContain(`Now ${usual} row${usual === 1 ? "" : "s"} for a step of the wheel: the usual for this terminal.`);
      await pause(300); // a list takes keys only after it could be read
      await leaveEnd(harness);
      expect(await oneReport(harness)).toBe(usual);
      for (let row = 0; row < 6; row += 1) { harness.stdin.type(`${ESC}[B`); await pause(30); }
      await vi.waitFor(() => expect(text(harness)).toContain("❯ 6 rows"));
      expect(await oneReport(harness), "the marked one").toBe(6);
      harness.stdin.type("\r");
      await vi.waitFor(() => expect(text(harness)).toContain("The chat now moves 6 rows for a step of the wheel: you set it"));
      expect(text(harness), "where one was before").toContain("point 89");
      await wheelRests();
      await leaveEnd(harness);
      expect(await oneReport(harness)).toBe(6);
      harness.stdin.type(END);
      await command(harness, "/scroll-speed usual");
      await vi.waitFor(() => expect(text(harness)).toContain("the usual for this terminal"));
      await wheelRests();
      await leaveEnd(harness);
      expect(await oneReport(harness)).toBe(usual);
    }, 30_000);

    it("Enter on what holds already keeps it: the usual does not become a number of one's own, and a typed number is so many rows", async () => {
      const harness = await chat();
      const usual = usualRows({}, process.platform, onlyWheelsHere);
      const isClosed = async (): Promise<void> => vi.waitFor(() => expect(text(harness)).not.toContain("Turn the wheel"));
      const opened = async (): Promise<void> => {
        await command(harness, "/scroll-speed");
        await vi.waitFor(() => expect(text(harness)).toContain("Turn the wheel"));
        await pause(300);
      };
      await opened();
      expect(text(harness)).toMatch(/❯ Usual +\d+ rows? in this terminal/u);
      harness.stdin.type("\r");
      await isClosed();
      expect(text(harness)).not.toMatch(/now moves|you set it/u);
      await command(harness, "/scroll-speed status");
      await vi.waitFor(() => expect(text(harness)).toContain("the usual for this terminal"));
      // The same number, chosen, is one's own; and Enter on it later changes nothing either.
      await opened();
      for (let row = 0; row < usual; row += 1) { harness.stdin.type(`${ESC}[B`); await pause(30); }
      harness.stdin.type("\r");
      await vi.waitFor(() => expect(text(harness)).toContain("you set it"));
      await opened();
      expect(text(harness)).toMatch(new RegExp(`❯ ${usual} row`, "u"));
      harness.stdin.type("\r");
      await isClosed();
      expect(text(harness).split("now moves")).toHaveLength(2);
      await opened();
      for (const [digit, marked] of [["4", "4 rows"], ["1", "1 row"], ["0", "10 rows"], ["7", "7 rows"]] as const) {
        harness.stdin.type(digit);
        await vi.waitFor(() => expect(text(harness)).toMatch(new RegExp(`❯ ${marked}`, "u")));
      }
      harness.stdin.type("\r");
      await vi.waitFor(() => expect(text(harness)).toContain("The chat now moves 7 rows"));
      await opened();
      harness.stdin.type("3 eggs");
      await isClosed();
      await vi.waitFor(() => expect(text(harness)).toMatch(/You +3 eggs/u));
    }, 30_000);

    it("Esc leaves everything as it was, and no report of the wheel becomes text", async () => {
      const harness = await chat();
      await command(harness, "/scroll-speed");
      await vi.waitFor(() => expect(text(harness)).toContain("Turn the wheel"));
      await pause(300);
      harness.stdin.type(`${ESC}[B`);
      await leaveEnd(harness);
      harness.stdin.type(ESC);
      await vi.waitFor(() => expect(text(harness)).not.toContain("Turn the wheel"));
      await vi.waitFor(() => expect(text(harness)).toContain("point 89"));
      await wheelRests();
      await leaveEnd(harness);
      expect(await oneReport(harness)).toBe(usualRows({}, process.platform, onlyWheelsHere));
      expect(text(harness)).not.toMatch(/\[<|64;10|now moves/u);
    }, 30_000);

    it("restores the exact scrolled-up position when Esc or typing closes /scroll-speed after trial scrolling", async () => {
      const harness = await chat();
      // Scroll up to a mid-transcript offset and let the wheel settle before opening /scroll-speed.
      for (let step = 0; step < 6; step += 1) { harness.stdin.type(mouse(64, 10, 5)); await pause(25); }
      await vi.waitFor(() => expect(below(harness)).toBeGreaterThanOrEqual(6));
      await wheelRests();
      const beforeEsc = below(harness);
      await command(harness, "/scroll-speed");
      await vi.waitFor(() => expect(text(harness)).toContain("Turn the wheel"));
      await pause(300);
      // Try a different speed and scroll further up.
      harness.stdin.type("5");
      await vi.waitFor(() => expect(text(harness)).toContain("❯ 5 rows"));
      harness.stdin.type(mouse(64, 10, 5));
      await vi.waitFor(() => expect(below(harness)).toBeGreaterThan(beforeEsc));
      // Esc cancels and puts the chat back at the exact scrolled-up offset.
      harness.stdin.type(ESC);
      await vi.waitFor(() => expect(text(harness)).not.toContain("Turn the wheel"));
      await vi.waitFor(() => expect(below(harness)).toBe(beforeEsc));
      await wheelRests();
      // Open again from the same scrolled-up offset, scroll up, and cancel by typing text.
      await command(harness, "/scroll-speed");
      await vi.waitFor(() => expect(text(harness)).toContain("Turn the wheel"));
      await pause(300);
      harness.stdin.type("5");
      await vi.waitFor(() => expect(text(harness)).toContain("❯ 5 rows"));
      harness.stdin.type(mouse(64, 10, 5));
      await vi.waitFor(() => expect(below(harness)).toBeGreaterThan(beforeEsc));
      harness.stdin.type("3 eggs");
      await vi.waitFor(() => expect(text(harness)).not.toContain("Turn the wheel"));
      await vi.waitFor(() => expect(text(harness)).toContain("3 eggs"));
      await vi.waitFor(() => expect(below(harness)).toBe(beforeEsc));
    }, 30_000);

    it.each([["Enter", "\r"], ["Esc", ESC]])("a swipe that runs on behind %s does not take the chat away from the newest line, and the next one counts", async (_name, key) => {
      const harness = await chat();
      await command(harness, "/scroll-speed");
      await vi.waitFor(() => expect(text(harness)).toContain("Turn the wheel"));
      await pause(300);
      harness.stdin.type("5");
      await vi.waitFor(() => expect(text(harness)).toContain("❯ 5 rows"));
      const swipe = async (count: number): Promise<void> => { for (let at = 0; at < count; at += 1) { harness.stdin.type(mouse(64, 10, 5)); await pause(15); } };
      await swipe(6);
      expect(below(harness)).toBeGreaterThan(0);
      harness.stdin.type(key);
      await swipe(20);
      await vi.waitFor(() => expect(text(harness)).not.toContain("Turn the wheel"));
      expect(text(harness)).toContain("point 89");
      expect(below(harness)).toBe(0);
      await wheelRests();
      await leaveEnd(harness);
      expect(await oneReport(harness)).toBe(key === ESC ? usualRows({}, process.platform, onlyWheelsHere) : 5);
    }, 30_000);

    it("says nothing of trying where the list hides the chat, and that a speed counts in every terminal", async () => {
      const harness = await mountFullscreen(44, 14, []);
      harness.handlers().onMessage({ id: "a1", role: "assistant", text: POINTS });
      await vi.waitFor(() => expect(text(harness)).toContain("point 89"));
      await command(harness, "/scroll-speed");
      await vi.waitFor(() => expect(text(harness)).toContain("Scroll speed"));
      expect(text(harness)).not.toContain("Turn the wheel");
      await pause(300);
      harness.stdin.type("2");
      await vi.waitFor(() => expect(text(harness)).toContain("❯ 2 rows"));
      harness.stdin.type("\r");
      await vi.waitFor(() => expect(text(harness).replace(/\s+/gu, " ")).toContain("for every terminal on this computer"));
    }, 20_000);

    it("says where it counts when the terminal scrolls the chat", async () => {
      const harness = await mountFullscreen(100, 40, undefined, undefined, false);
      await command(harness, "/scroll-speed 4");
      await vi.waitFor(() => expect(text(harness).replace(/\s+/gu, " ")).toContain("The chat now moves 4 rows for a step of the wheel: you set it, for every terminal on this computer. Here your terminal scrolls the chat"));
      await command(harness, "/scroll-speed 40");
      await vi.waitFor(() => expect(text(harness)).toContain("/scroll-speed [1-10|usual|status]"));
    }, 20_000);
  });

  describe("/message-box", () => {
    /** Everything the first screen holds, scrollback included. */
    const printed = (harness: Harness): string => {
      const buffer = harness.terminal.buffer.normal;
      return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "").join("\n");
    };
    const count = (text: string, part: string): number => text.split(part).length - 1;
    const say = (harness: Harness, from: number, to: number): void => {
      for (let i = from; i < to; i += 1) {
        harness.handlers().onMessage({ id: `u${i}`, role: "user", text: `question ${i}?` });
        harness.handlers().onMessage({ id: `a${i}`, role: "assistant", text: `reply ${i}.` });
      }
    };
    async function command(harness: Harness, line: string): Promise<void> {
      harness.stdin.type(line);
      await pause(120);
      harness.stdin.type(`${ESC}`);
      await pause(120);
      harness.stdin.type("\r");
      await pause(250);
    }

    it("goes to the bottom at once, scrolls there, and coming back writes only what is new, everything once", async () => {
      const harness = await mountFullscreen(80, 24, undefined, undefined, false);
      say(harness, 0, 20);
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("reply 19."));
      await command(harness, "/message-box on");
      await vi.waitFor(() => expect(harness.terminal.buffer.active.type).toBe("alternate"));
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("reply 19."));
      const box = find(screen(harness.terminal));
      for (let press = 0; press < 12; press += 1) { harness.stdin.type(PAGE_UP); await pause(30); }
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("question 0?"));
      expect(find(screen(harness.terminal))).toBe(box);
      say(harness, 20, 40);
      await pause(100);
      await command(harness, "/message-box off");
      await vi.waitFor(() => expect(harness.terminal.buffer.active.type).toBe("normal"));
      await vi.waitFor(() => expect(printed(harness)).toContain("reply 39."));
      const all = printed(harness);
      expect(count(all, "shell line"), all).toBe(1);
      for (let i = 0; i < 40; i += 1) expect(count(all, `reply ${i}.`), `reply ${i}\n${all}`).toBe(1);
      // And once more: the chat goes on in the scrollback as if it had never left.
      await command(harness, "/message-box on");
      say(harness, 40, 42);
      await command(harness, "/message-box off");
      await vi.waitFor(() => expect(printed(harness)).toContain("reply 41."));
      for (let i = 0; i < 42; i += 1) expect(count(printed(harness), `reply ${i}.`)).toBe(1);
      expect(count(printed(harness), "shell line")).toBe(1);
    }, 30_000);

    it("a chat that opened at the bottom writes all of itself into the terminal when it goes back", async () => {
      const harness = await mountFullscreen(80, 24);
      say(harness, 0, 30);
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("reply 29."));
      await command(harness, "/message-box off");
      await vi.waitFor(() => expect(printed(harness)).toContain("reply 29."));
      for (let i = 0; i < 30; i += 1) expect(count(printed(harness), `reply ${i}.`), printed(harness)).toBe(1);
      expect(screen(harness.terminal).join("\n")).toContain("What should we do?");
    }, 30_000);

    it("/access on lets the terminal scroll, and /access off takes the box back to the bottom", async () => {
      const harness = await mountFullscreen(80, 24);
      await command(harness, "/access on");
      await vi.waitFor(() => expect(harness.terminal.buffer.active.type).toBe("normal"));
      await command(harness, "/access off");
      await vi.waitFor(() => expect(harness.terminal.buffer.active.type).toBe("alternate"));
    }, 30_000);

    it.each([[80, 24], [100, 30]] as const)("a list that leaves the chat no row takes no step away, in a window of %i by %i", async (columns, rows) => {
      const harness = await mountFullscreen(columns, rows);
      const rowOf = (words: RegExp): number => screen(harness.terminal).findIndex((line) => words.test(line));
      const steps = (): number[] => [rowOf(/Read .*cart\.js/u), rowOf(/Searched/u), rowOf(/Read .*tax\.js/u)];
      await ask(harness, "look at it");
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      for (const [id, name, detail] of [["t1", "file_read", "src/cart.js"], ["t2", "grep", "price"], ["t3", "file_read", "src/tax.js"]] as const)
        for (const state of ["running", "ok"] as const) harness.handlers().onTool({ id, name, detail, state, ...(state === "ok" ? { output: "x", summary: "9 lines" } : {}) });
      await vi.waitFor(() => expect(steps()[2]).toBeGreaterThan(0), { timeout: 5_000 });
      const before = steps();
      harness.stdin.type("/");
      await vi.waitFor(() => expect(rowOf(/\/model/u)).toBeGreaterThan(0));
      await pause(300);
      // Right above the live row, all that has room there.
      expect(rowOf(/Esc stops/u) - steps()[2]!, screen(harness.terminal).join("\n")).toBe(2);
      harness.stdin.type("\u007f");
      await vi.waitFor(() => expect(rowOf(/\/model/u)).toBe(-1));
      await pause(300);
      expect(steps(), screen(harness.terminal).join("\n")).toEqual(before);
    }, 30_000);

    it("steps that stood right below the question stand above the live row again when the terminal scrolls", async () => {
      const harness = await mountFullscreen(100, 40);
      const rowOf = (words: RegExp): number => screen(harness.terminal).findIndex((line) => words.test(line));
      const between = (): number => rowOf(/Esc stops/u) - rowOf(/Read .*cart\.js/u);
      await ask(harness, "look at it");
      harness.handlers().onStatus({ busy: true, statusLabel: "working" });
      harness.handlers().onTool({ id: "t1", name: "file_read", detail: "src/cart.js", state: "running" });
      harness.handlers().onTool({ id: "t1", name: "file_read", detail: "src/cart.js", state: "ok", output: "x", summary: "9 lines" });
      await vi.waitFor(() => expect(rowOf(/Read .*cart\.js/u)).toBeGreaterThan(0), { timeout: 5_000 });
      expect(between(), screen(harness.terminal).join("\n")).toBeGreaterThan(10);
      await command(harness, "/message-box off");
      await vi.waitFor(() => expect(harness.terminal.buffer.active.type).toBe("normal"));
      await pause(300);
      expect(between(), screen(harness.terminal).join("\n")).toBe(2);
      await command(harness, "/message-box on");
      await vi.waitFor(() => expect(harness.terminal.buffer.active.type).toBe("alternate"));
      await pause(300);
      expect(between(), screen(harness.terminal).join("\n")).toBeGreaterThan(10);
    }, 30_000);

    it("an answer that is being written goes along both ways", async () => {
      const harness = await mountFullscreen(80, 24, undefined, undefined, false);
      await ask(harness, "a long one");
      harness.handlers().onStreamDelta(paragraphs(60));
      await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(59));
      await command(harness, "/message-box on");
      for (let press = 0; press < 12; press += 1) { harness.stdin.type(PAGE_UP); await pause(30); }
      await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(0));
      harness.handlers().onStreamDelta("the end");
      await command(harness, "/message-box off");
      harness.handlers().onStreamEnd();
      harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
      await vi.waitFor(() => expect(printed(harness)).toContain("the end"));
      await pause(200);
      for (const i of [0, 30, 59]) expect(count(printed(harness), `paragraph ${i} of`), printed(harness)).toBe(1);
    }, 30_000);

    it("shows the centered New message pill on 221x61 when wheeling up before an overflowing answer lands", async () => {
      const harness = await mountFullscreen(221, 61, []);
      await ask(harness, "first turn");
      harness.handlers().onStreamDelta(Array.from({ length: 18 }, (_, i) => `intro line ${i}`).join("\n"));
      harness.handlers().onStreamEnd();
      harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("intro line 17"));

      // Send a second prompt while everything still fits in the 61-row screen.
      await ask(harness, "summarize what is done so far");
      await pause(120);
      // Wheel up 28 notches inside the left transcript region.
      for (let i = 0; i < 28; i += 1) {
        harness.stdin.type(`${ESC}[<64;50;20M`);
        await pause(15);
      }
      // Now a long answer lands that overflows the 61-row viewport.
      const longAnswer = Array.from({ length: 36 }, (_, i) => `summary detail line ${i}`).join("\n");
      harness.handlers().onStreamDelta(longAnswer);
      harness.handlers().onStreamEnd();
      harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });

      await vi.waitFor(
        () => expect(screen(harness.terminal).join("\n")).toContain("New message"),
        { timeout: 10_000 },
      );
      const lines = screen(harness.terminal);
      const newsRowIdx = lines.findIndex((line) => line.includes("New message"));
      const composerIdx = lines.findIndex((line) => line.includes("What should we do?"));
      expect(newsRowIdx).toBeGreaterThan(0);
      expect(newsRowIdx).toBeLessThan(composerIdx);
    }, 30_000);

    it.each([[120, 34], [80, 24]] as const)(
      "keeps the sticky user prompt row cleanly below the top header on %ix%i while scrolled up",
      async (columns, rows) => {
        const harness = await mountFullscreen(columns, rows, []);
        await ask(harness, "Create realistic physics for Neon District");
        harness.handlers().onStreamDelta(paragraphs(30));
        harness.handlers().onStreamEnd();
        harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("paragraph 29 of"));

        // Enable /focus so a compact top header bar occupies row 0 above the scrollable viewport.
        await command(harness, "/focus on");
        await vi.waitFor(() => expect(screen(harness.terminal)[0]).toContain("focus"));

        // Scroll up partway into the long answer so the user prompt sits above the viewport top edge.
        for (let i = 0; i < 4; i += 1) {
          harness.stdin.type(`${ESC}[<64;20;8M`);
          await pause(25);
        }
        await vi.waitFor(() => {
          const lines = screen(harness.terminal);
          expect(lines[0]).toContain("focus");
          expect(lines[1]).toContain("You");
          expect(lines[1]).toContain("Create realistic physics");
        }, { timeout: 10_000 });
      },
      30_000,
    );
  });
});

describe("--fullscreen jump keys", () => {
  it("Shift-PgUp jumps to the first message and Shift-PgDn back to the newest line", async () => {
    const harness = await mountFullscreen(80, 24);
    await askForCode(harness);
    // The person's message stays pinned above a long answer, so the answer's first line is what marks the top.
    expect(screen(harness.terminal).join("\n")).not.toContain("Here is code:");
    harness.stdin.type(SHIFT_PAGE_UP);
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("Here is code:"));
    expect(rowIndex(screen(harness.terminal), /^ *Done\.$/)).toBeLessThan(0);
    harness.stdin.type(SHIFT_PAGE_DOWN);
    await vi.waitFor(() => expect(rowIndex(screen(harness.terminal), /^ *Done\.$/)).toBeGreaterThan(0));
    expect(screen(harness.terminal).join("\n")).not.toContain("Here is code:");
    // Alt-PgUp jumps too, for terminals that keep Shift-PgUp for their own scrollback.
    harness.stdin.type(ALT_PAGE_UP);
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("Here is code:"));
  }, 30_000);
});
