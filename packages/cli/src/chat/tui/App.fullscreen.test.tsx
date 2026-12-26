import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * Ink paints nothing interactive when it believes it runs in CI (`is-in-ci`, read once at import), which
 * would make this terminal-level test vacuous on a CI runner. Pin it off before Ink loads.
 */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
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
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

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
const PAGE_UP = `${ESC}[5~`;
const PAGE_DOWN = `${ESC}[6~`;
const END = `${ESC}[4~`;
const SECOND_ANSWER = "Second reply:\n" + Array.from({ length: 24 }, (_, i) => `settling row ${i}`).join("\n");

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The rows on screen. `--fullscreen` draws on the ALTERNATE buffer (no scrollback), so the screen is
 * the whole truth — read the active buffer after `ESC[?1049h`, never the normal buffer's scrollback.
 */
function screen(terminal: Terminal): string[] {
  const buffer = terminal.buffer.active;
  return Array.from({ length: terminal.rows }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? "");
}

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
  expect(screen(harness.terminal).join("\n"), "mid-stream: the composer is still on screen").toMatch(/^❯ /m);
  harness.handlers().onStreamEnd();
  harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
  await pause(250);
  harness.handlers().onStatus({ contextUsed: 3_000, contextMax: 100_000 });
  await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toMatch(/working…|Esc or Ctrl-C to interrupt/));
  await pause(200);
}

const CODE_ROW = /^const v(\d+) = \1 \* 2; \/\/ ?(x*)$/;

/**
 * Every row of the frame is intact: code rows are whole, the numbers visible are
 * consecutive (no row painted over another), the prose keeps its first character, and the header and
 * composer boxes keep their borders. Returns the code line numbers on screen.
 */
function expectIntactFrame(rows: readonly string[], label: string): number[] {
  const frame = rows.join("\n");
  const numbers: number[] = [];
  for (const row of rows) {
    if (/const v\d+ =/.test(row)) {
      const match = CODE_ROW.exec(row);
      expect(match, `${label}: code row broken: ${JSON.stringify(row)}\n${frame}`).not.toBeNull();
      expect(match![2]!.length, `${label}: code row lost characters\n${frame}`).toBe(Number(match![1]));
      numbers.push(Number(match![1]));
    }
    if (row.includes("ere is code")) expect(row, `${label}: prose row broken\n${frame}`).toBe("Here is code:");
    if (row.includes("Done.")) expect(row, `${label}: last line not on its own row\n${frame}`).toBe("Done.");
    if (row.includes("What should we do?")) expect(row, `${label}: the message box lost its mark\n${frame}`).toMatch(/^❯ /);
  }
  numbers.forEach((n, i) => {
    if (i > 0) expect(n, `${label}: code rows not consecutive (${numbers.join(",")})\n${frame}`).toBe(numbers[i - 1]! + 1);
  });
  return numbers;
}

/** The row of the message box. */
const find = (rows: readonly string[]): number => rows.map((row) => row.startsWith("❯ ")).lastIndexOf(true);

function rowIndex(rows: readonly string[], pattern: RegExp): number {
  return rows.findIndex((row) => pattern.test(row));
}

describe("--fullscreen settled transcript (F35)", () => {
  it("says in the header what Omega may do, and the header goes with the first message", async () => {
    const harness = await mountFullscreen(80, 24);
    harness.handlers().onMessage({ id: "start-safety-1", role: "system", text: "Omega asks before it changes anything here." });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/^Omega in \S.*\nOmega asks before it changes anything here\.\n\n/u));
    expect(screen(harness.terminal).join("\n").match(/Omega asks before/gu)).toHaveLength(1);
    expect(screen(harness.terminal).join("\n")).toContain("Try: explain this project");
    harness.handlers().onMessage({ id: "u-9", role: "user", text: "hello" });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/Omega asks before it changes anything here\.\n\n❯ hello/u));
    expect(screen(harness.terminal).join("\n")).not.toMatch(/Omega in |Try: /u);
  });

  it("a line about what Omega may do that comes after the first message stands in the chat", async () => {
    const harness = await mountFullscreen(80, 24);
    harness.handlers().onMessage({ id: "u-9", role: "user", text: "hello" });
    harness.handlers().onMessage({ id: "start-safety-1", role: "system", text: "It asks before it changes anything." });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/❯ hello\n[^]*Omega asks before it changes anything\./u));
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
      const done = rowIndex(settled, /^Done\.$/);
      expect(done, settled.join("\n")).toBeGreaterThan(0);
      expect(settled[done - 1], settled.join("\n")).toBe("");
      expect(settled[done - 2], settled.join("\n")).toMatch(/const v29 = /);
      // The header went with the first message: the rows are the conversation's.
      expect(settled.join("\n")).not.toContain("Omega in ");

      // PageUp walks back through the whole answer; every intermediate frame is intact.
      const seen = new Set(shown);
      let frame = settled;
      for (let press = 0; press < 12 && rowIndex(frame, /^❯ show code$/) < 0; press += 1) {
        const before = frame.join("\n");
        harness.stdin.type(PAGE_UP);
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toBe(before), { timeout: 5_000 });
        await pause(80);
        frame = screen(harness.terminal);
        for (const n of expectIntactFrame(frame, `after ${press + 1} PageUp`)) seen.add(n);
      }
      // The top of the conversation: the prompt, an empty row, then the answer's first line intact.
      const you = rowIndex(frame, /^❯ show code$/);
      expect(you, frame.join("\n")).toBeGreaterThanOrEqual(0);
      expect(frame.slice(you + 1, you + 3), frame.join("\n")).toEqual(["", "Here is code:"]);
      expect([...seen].sort((a, b) => a - b), "every code line was on screen at some scroll position").toEqual(Array.from({ length: 30 }, (_, i) => i));

      // PageDown comes back to the newest line.
      for (let press = 0; press < 12 && rowIndex(frame, /^Done\.$/) < 0; press += 1) {
        const before = frame.join("\n");
        harness.stdin.type(PAGE_DOWN);
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toBe(before), { timeout: 5_000 });
        await pause(80);
        frame = screen(harness.terminal);
        expectIntactFrame(frame, `after ${press + 1} PageDown`);
      }
      expect(rowIndex(frame, /^Done\.$/), frame.join("\n")).toBeGreaterThan(0);
    }, 30_000);
  }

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
    const anchoredRow = scrolled.find((row) => /^const v\d+ =/.test(row));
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
    expect(latest.join("\n")).not.toContain("Enter goes down");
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
    expect(read.length, screen(harness.terminal).join("\n")).toBeGreaterThan(5);
    const place = screen(harness.terminal).slice(0, 12);

    // Every frame on the way counts, not only the last one.
    const moved: string[] = [];
    harness.stdout.onScreen = () => {
      const now = screen(harness.terminal).slice(0, 12);
      if (now.join("\n") !== place.join("\n")) moved.push(now.join("\n"));
    };
    for (let i = 60; i < 90; i += 1) {
      harness.handlers().onStreamDelta(`paragraph ${i} of the answer\n\n`);
      await pause(10);
    }
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/\d+ new lines · Enter goes down/u));
    harness.handlers().onStreamEnd();
    harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await pause(300);
    harness.stdout.onScreen = undefined;
    expect(moved, `moved ${moved.length} times`).toEqual([]);
    expect(shownParagraphs(harness).slice(0, read.length), "the row about the running work went, so there can be more below").toEqual(read);

    // With something in the box Enter would send it, so the line names another key; Esc, for nothing runs that it would stop.
    harness.stdin.type("half a sen");
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/new lines · Esc goes down · Ctrl\+F finds words/u));
    harness.stdin.type(String.fromCharCode(21)); // Ctrl+U
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/new lines · Enter goes down/u));
    expect(shownParagraphs(harness).slice(0, read.length)).toEqual(read);
    // While Ctrl+R searches the old messages, Enter takes the one that was found.
    harness.stdin.type(String.fromCharCode(18));
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/new lines below/u));
    harness.stdin.type(ESC);
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/new lines · Enter goes down/u));
    harness.stdin.type("\r");
    await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(89));
    expect(screen(harness.terminal).join("\n")).not.toContain("Enter goes down");
    expect(harness.submitted).toEqual(["a long one"]);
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
    expect(screen(harness.terminal).join("\n")).toContain("❯ half");
    expect(screen(harness.terminal).join("\n")).not.toContain("Esc again");
    harness.stdin.type(String.fromCharCode(21)); // Ctrl+U
    await pause(700);
    await goUp();

    harness.stdin.type(ESC);
    await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(59));
    expect(screen(harness.terminal).join("\n")).not.toContain("❯ a long one▍");
    await pause(700);
    await goUp();
    harness.stdin.type(ESC);
    await pause(150);
    harness.stdin.type(ESC);
    await vi.waitFor(() => expect(screen(harness.terminal).at(-4) ?? "", screen(harness.terminal).join("\n")).toContain("a long one"));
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
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/Team/u));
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
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain(end));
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
      await send(harness, mouse(0, to.col + 3, to.row, true));
      expect(copied).toEqual([PROSE.slice(PROSE.indexOf("session"), PROSE.indexOf(" back."))]);
      const rows = screen(harness.terminal);
      expect(rows.at(-1), "below the message box, over no text").toMatch(/\S · Copied$/u);
      expect(rows.filter((row) => row.includes("Copied"))).toHaveLength(1);
      // The next key takes the mark away and is an ordinary key.
      await send(harness, "x");
      expect(reversed(harness)).not.toContain("session");
      expect(screen(harness.terminal).join("\n")).toMatch(/^❯ x/mu);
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

    it("the mark stays on its words while an answer arrives, and the chat follows again when the button is up", async () => {
      const copied: string[] = [];
      const harness = await answered(copied);
      await ask(harness, "go on");
      const word = find(harness, "domain");
      await send(harness, mouse(0, word.col, word.row), mouse(32, word.col + 5, word.row));
      for (let i = 0; i < 20; i += 1) { harness.handlers().onStreamDelta(`paragraph ${i} of the answer\n\n`); await pause(5); }
      await vi.waitFor(() => expect(reversed(harness)).toBe("domain"));
      await send(harness, mouse(0, word.col + 5, word.row, true));
      expect(copied).toEqual(["domain"]);
      await vi.waitFor(() => expect(shownParagraphs(harness)).toContain(19)); // it follows again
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
        await pause(400);
        expect(firstPoint(harness)).toBeLessThan(277);
        await send(harness, end);
        const place = firstPoint(harness);
        await pause(500);
        expect(firstPoint(harness), `after ${JSON.stringify(end)}`).toBe(place);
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
        return [`row ${row}`, ...screen(harness.terminal).slice(row - 1).map((line) => line.replace(/waiting \d+s| · Copied$/u, "").replace(/\s+║$/u, "║"))].join("\n");
      };
      const before = card();
      await send(harness, mouse(64, 10, 5), mouse(64, 10, 5), mouse(64, 10, 38), mouse(65, 10, 38));
      expect(screen(harness.terminal).join("\n")).not.toContain("point 59");
      expect(card(), "the wheel moved something in the card").toBe(before);
      // Enter answers the card, so nothing on the screen may say that it goes down.
      expect(screen(harness.terminal).join("\n")).toContain("More below");
      expect(screen(harness.terminal).join("\n")).not.toMatch(/(?:Enter|End) goes down/u);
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
      const below = screen(harness.terminal).slice(-2); // what Omega may do, and where one works
      harness.stdin.type(CTRL_F);
      await vi.waitFor(() => expect(text(harness)).toContain("Find in this chat:"));
      expect(screen(harness.terminal).slice(-2)).toEqual(below);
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
      expect(text(harness)).toContain("❯ half a sentence");
      expect(inverse(harness)).toBe("");
      expect(harness.submitted).toEqual([]);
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
      await vi.waitFor(() => expect(text(harness)).toMatch(/● .* · Esc stops/u));
      harness.stdin.type(CTRL_F);
      await vi.waitFor(() => expect(text(harness)).toContain("Find in this chat:"));
      // What Omega does stays on the screen; Esc closes the search there and stops nothing.
      expect(text(harness)).toMatch(/● \S.* · \d+s$/mu);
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

    it("is in the list under the message, and nothing of it in the ordinary chat", async () => {
      const harness = await longChat();
      harness.stdin.type(`${ESC}[B`);
      await vi.waitFor(() => expect(text(harness)).toContain("Find words in this chat"));
      const ordinary = await mountFullscreen(80, 30, undefined, undefined, false);
      ordinary.handlers().onMessage({ id: "u0", role: "user", text: "Where do pears grow?" });
      await vi.waitFor(() => expect(text(ordinary)).toContain("pears grow"));
      ordinary.stdin.type(CTRL_F);
      await pause(120);
      expect(text(ordinary)).not.toContain("Find in this chat:");
      ordinary.stdin.type(`${ESC}[B`);
      await vi.waitFor(() => expect(text(ordinary)).toContain("What Omega may do"));
      expect(text(ordinary)).not.toContain("Find words");
    }, 30_000);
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
  });
});
