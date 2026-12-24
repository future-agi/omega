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
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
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
const SHIFT_PAGE_UP = `${ESC}[5;2~`;
const SHIFT_PAGE_DOWN = `${ESC}[6;2~`;
const ALT_PAGE_UP = `${ESC}[5;3~`;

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
  readonly stdin: KeyStdin;
  readonly handlers: () => TuiEventHandlers;
  readonly submitted: string[];
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function mountFullscreen(columns: number, rows: number, ready: RegExp = /type a task/): Promise<Harness> {
  const terminal = new Terminal({ cols: columns, rows, scrollback: 1000, allowProposedApi: true, convertEol: true });
  // What `omega chat --fullscreen` writes before the first frame (entry.tsx): alt-screen + cursor home.
  terminal.write(`${ESC}[?1049h${ESC}[H`);
  const stdout = new TerminalStdout(columns, rows, terminal);
  const stdin = new KeyStdin();
  const submitted: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(h) { handlers = h; h.onStatus({ statusLabel: "ready", busy: false }); },
    stop() { handlers = undefined; },
    submit(text) { submitted.push(text); handlers?.onStatus({ busy: true, statusLabel: "thinking" }); },
    interrupt() {},
    resolveApproval() {},
  };
  const instance = inkRender(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      fullscreen
      env={{ OMEGA_TUI_FULLSCREEN_MOUSE: "0" }}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false }
  );
  cleanups.push(() => { instance.unmount(); instance.cleanup(); terminal.dispose(); });
  await vi.waitFor(() => expect(terminal.buffer.active.type).toBe("alternate"));
  await vi.waitFor(() => expect(screen(terminal).join("\n")).toMatch(ready));
  const liveHandlers = (): TuiEventHandlers => {
    // A render loop or a thrown render unmounts the app, which stops the controller: say so, with the screen.
    if (handlers === undefined) throw new Error(`the app stopped its controller mid-session:\n${screen(terminal).join("\n")}`);
    return handlers;
  };
  return { terminal, stdin, handlers: liveHandlers, submitted };
}

/**
 * Ask, stream the `#sim:code` answer the way the mock paces it (small chunks, a few ms apart), and hold
 * the stream open until the live block has grown to its row budget — the frames where the transcript
 * viewport is squeezed to a row or two above it — then settle the turn.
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
  // Keep the turn open until the live block has revealed up to its row budget: the transcript viewport
  // above it is down to a row or two, the frames where the layout feeds back hardest. Stay there a bit.
  await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/earlier lines — /), { timeout: 10_000 });
  await pause(300);
  expect(screen(harness.terminal).join("\n"), "mid-stream: the composer is still on screen").toMatch(/^│ › /m);
  harness.handlers().onStreamEnd();
  harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
  await pause(250);
  harness.handlers().onStatus({ contextUsed: 3_000, contextMax: 100_000 });
  await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toMatch(/working…|Esc or Ctrl-C to interrupt/));
  await pause(200);
}

const CODE_ROW = /^ {2}│ const v(\d+) = \1 \* 2; \/\/ (x*) *│$/;

/**
 * Every row of the frame is intact: code rows sit inside the box borders, the numbers visible are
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
    if (row.includes("ere is code")) expect(row, `${label}: prose row broken\n${frame}`).toBe("  Here is code:");
    if (row.includes("Done.")) expect(row, `${label}: last line not on its own row\n${frame}`).toBe("  Done.");
    if (row.includes("/help commands")) expect(row, `${label}: header box lost its left border\n${frame}`).toMatch(/^│ {2}\/help commands/);
    if (row.includes("type a task")) expect(row, `${label}: composer box lost its left border\n${frame}`).toMatch(/^│ › /);
  }
  numbers.forEach((n, i) => {
    if (i > 0) expect(n, `${label}: code rows not consecutive (${numbers.join(",")})\n${frame}`).toBe(numbers[i - 1]! + 1);
  });
  return numbers;
}

function rowIndex(rows: readonly string[], pattern: RegExp): number {
  return rows.findIndex((row) => pattern.test(row));
}

describe("--fullscreen settled transcript (F35)", () => {
  for (const [columns, rows] of [[80, 24], [80, 30], [80, 40], [110, 24], [110, 30], [110, 40]] as const) {
    it(`a code answer taller than a ${columns}x${rows} alternate screen settles intact and scrolls through every line`, async () => {
      const harness = await mountFullscreen(columns, rows);
      await askForCode(harness);

      // The settled frame, pinned to the newest line: the end of the code box, then `Done.` below it.
      const settled = screen(harness.terminal);
      const shown = expectIntactFrame(settled, "settled");
      expect(shown.length, settled.join("\n")).toBeGreaterThan(0);
      expect(shown.at(-1), settled.join("\n")).toBe(29);
      const done = rowIndex(settled, /^ {2}Done\.$/);
      expect(done, settled.join("\n")).toBeGreaterThan(0);
      expect(settled[done - 1], settled.join("\n")).toMatch(/^ {2}╰─+╯$/);
      expect(settled[done - 2], settled.join("\n")).toMatch(/const v29 = /);
      // The header keeps both of its borders (it was squashed onto two rows).
      expect(settled[0], settled.join("\n")).toMatch(/^╭─+╮$/);
      expect(settled.join("\n")).toContain("Ω OMEGA");

      // PageUp walks back through the whole answer; every intermediate frame is intact.
      const seen = new Set(shown);
      let frame = settled;
      for (let press = 0; press < 12 && rowIndex(frame, /^▌ you$/) < 0; press += 1) {
        const before = frame.join("\n");
        harness.stdin.type(PAGE_UP);
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toBe(before), { timeout: 5_000 });
        await pause(80);
        frame = screen(harness.terminal);
        for (const n of expectIntactFrame(frame, `after ${press + 1} PageUp`)) seen.add(n);
      }
      // The top of the conversation: the prompt, then the answer's header and its first line intact.
      const you = rowIndex(frame, /^▌ you$/);
      expect(you, frame.join("\n")).toBeGreaterThanOrEqual(0);
      expect(frame[you + 1], frame.join("\n")).toBe("  show code");
      const omega = rowIndex(frame, /^▌ omega$/);
      expect(omega, frame.join("\n")).toBeGreaterThan(you);
      expect(frame[omega + 1], frame.join("\n")).toBe("  Here is code:");
      expect([...seen].sort((a, b) => a - b), "every code line was on screen at some scroll position").toEqual(Array.from({ length: 30 }, (_, i) => i));

      // PageDown comes back to the newest line.
      for (let press = 0; press < 12 && rowIndex(frame, /^ {2}Done\.$/) < 0; press += 1) {
        const before = frame.join("\n");
        harness.stdin.type(PAGE_DOWN);
        await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toBe(before), { timeout: 5_000 });
        await pause(80);
        frame = screen(harness.terminal);
        expectIntactFrame(frame, `after ${press + 1} PageDown`);
      }
      expect(rowIndex(frame, /^ {2}Done\.$/), frame.join("\n")).toBeGreaterThan(0);
    }, 30_000);
  }
});

/** The transcript rows (between the header and the composer), without the hints. */
function transcriptRows(rows: readonly string[]): string[] {
  return rows.filter((row) => /const v\d+ =|Here is code|Done\.|^▌ (you|omega)$|show code/.test(row));
}

describe("--fullscreen scroll position", () => {
  it("a message that arrives while scrolled up leaves the view where it was and says a new message came", async () => {
    const harness = await mountFullscreen(80, 24);
    await askForCode(harness);
    harness.stdin.type(PAGE_UP);
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/lines newer · PgDn/));
    await pause(150);
    const before = screen(harness.terminal);
    const reading = transcriptRows(before);
    const newer = Number(/↓ (\d+) lines? newer/.exec(before.join("\n"))![1]);

    // A scheduled turn (no submit) appends its prompt and answer below the view.
    harness.handlers().onMessage({ id: "sched-you", role: "user", text: "SCHEDULED prompt" });
    harness.handlers().onMessage({ id: "sched-answer", role: "assistant", text: "SCHEDULED answer" });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/new messages · PgDn/));
    await pause(150);
    const after = screen(harness.terminal);
    expect(transcriptRows(after), after.join("\n")).toEqual(reading);
    expect(after.join("\n")).not.toContain("SCHEDULED");
    const grown = Number(/↓ (\d+) lines? newer · 2 new messages · PgDn/.exec(after.join("\n"))![1]);
    expect(grown, after.join("\n")).toBeGreaterThan(newer);

    // Shift-PgDn jumps to the newest line.
    harness.stdin.type(SHIFT_PAGE_DOWN);
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("SCHEDULED answer"));
    expect(screen(harness.terminal).join("\n")).not.toMatch(/lines? newer/);
  }, 30_000);

  it("PgUp pressed while the stream fills the screen does not leave the settled answer scrolled away", async () => {
    const harness = await mountFullscreen(80, 24);
    harness.stdin.type("show code");
    await pause(60);
    harness.stdin.type("\r");
    await vi.waitFor(() => expect(harness.submitted).toContain("show code"));
    for (let at = 0; at < CODE_ANSWER.length; at += 8) {
      harness.handlers().onStreamDelta(CODE_ANSWER.slice(at, at + 8));
      await pause(6);
    }
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toMatch(/earlier lines — /), { timeout: 10_000 });
    await pause(200);
    for (let press = 0; press < 3; press += 1) {
      harness.stdin.type(PAGE_UP);
      await pause(60);
    }
    harness.handlers().onStreamEnd();
    harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
    await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).not.toMatch(/working…|Esc or Ctrl-C to interrupt/));
    await pause(300);
    const settled = screen(harness.terminal);
    expect(rowIndex(settled, /^ {2}Done\.$/), settled.join("\n")).toBeGreaterThan(0);
    expect(settled.join("\n")).not.toMatch(/lines? newer/);
  }, 30_000);

  it("Shift-PgUp jumps to the first message and Shift-PgDn back to the newest line", async () => {
    const harness = await mountFullscreen(80, 24);
    await askForCode(harness);
    harness.stdin.type(SHIFT_PAGE_UP);
    await vi.waitFor(() => expect(rowIndex(screen(harness.terminal), /^▌ you$/)).toBeGreaterThanOrEqual(0));
    const top = screen(harness.terminal);
    expect(top[rowIndex(top, /^▌ you$/) + 1], top.join("\n")).toBe("  show code");
    expect(top.join("\n")).not.toMatch(/earlier lines|older message/);
    harness.stdin.type(SHIFT_PAGE_DOWN);
    await vi.waitFor(() => expect(rowIndex(screen(harness.terminal), /^ {2}Done\.$/)).toBeGreaterThan(0));
    expect(screen(harness.terminal).join("\n")).not.toMatch(/lines? newer/);
    // Alt-PgUp jumps too, for terminals that keep Shift-PgUp for their own scrollback.
    harness.stdin.type(ALT_PAGE_UP);
    await vi.waitFor(() => expect(rowIndex(screen(harness.terminal), /^▌ you$/)).toBeGreaterThanOrEqual(0));
  }, 30_000);
});

describe("--fullscreen approval card at small sizes", () => {
  for (const [columns, rows] of [[30, 10], [40, 12]] as const) {
    it(`keeps the choices, the key hint and the bottom border on screen at ${columns}x${rows} mid-stream`, async () => {
      const harness = await mountFullscreen(columns, rows, /›/);
      harness.stdin.type("go");
      await pause(60);
      harness.stdin.type("\r");
      await vi.waitFor(() => expect(harness.submitted).toContain("go"));
      harness.handlers().onStreamDelta("working on it");
      await pause(100);
      harness.handlers().onApproval({ id: "ap-small", command: "echo second", risk: "medium", kind: "shell" });
      await vi.waitFor(() => expect(screen(harness.terminal).join("\n")).toContain("echo second"));
      await pause(300);
      const frame = screen(harness.terminal);
      const text = frame.join("\n");
      expect(text, text).toMatch(/deny/);
      expect(text, text).toMatch(/once/);
      const bottom = frame.findIndex((row) => /^\s*╚═*╝\s*$/.test(row));
      expect(bottom, text).toBeGreaterThan(0);
      // The command stays on screen above the choices and the border.
      const command = frame.findIndex((row) => row.includes("echo second"));
      expect(command, text).toBeGreaterThanOrEqual(0);
      expect(command, text).toBeLessThan(bottom);
    }, 30_000);
  }
});
