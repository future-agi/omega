import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * Ink paints no repainting region at all when it believes it runs in CI (`is-in-ci`, read once at
 * import), which would make this terminal-level test vacuous on a CI runner. Pin it off for this file
 * before Ink loads; the original values come back afterwards.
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
  written = "";
  constructor(readonly columns: number, readonly rows: number, private readonly terminal: Terminal) {
    super();
  }
  write = (chunk: string): boolean => {
    this.written += chunk;
    this.terminal.write(chunk);
    return true;
  };
}

class QuietStdin extends EventEmitter {
  readonly isTTY = true;
  setRawMode(): void {}
  setEncoding(): void {}
  read(): null { return null; }
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
}

/** A TTY-shaped stdin the test types into: Ink pulls each chunk with `read()` after a `readable` event. */
class KeyStdin extends QuietStdin {
  private pending: string | null = null;
  override read(): null {
    const chunk = this.pending;
    this.pending = null;
    return chunk as null;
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

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function terminalText(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "").join("\n");
}

/** A long plain answer (the PTY sweep's `#sim:long` shape): 120 numbered lines, then a last line. */
const LONG_ANSWER = Array.from({ length: 120 }, (_, i) => `line ${i + 1} of the long answer`).join("\n") + "\nDone.";

const ESC = String.fromCharCode(27);
const PASTE = `${ESC}[200~first pasted line\nsecond pasted line\nthird pasted line\nfourth pasted line${ESC}[201~`;

interface Harness {
  readonly terminal: Terminal;
  readonly stdout: TerminalStdout;
  readonly stdin: KeyStdin;
  readonly handlers: () => TuiEventHandlers;
  readonly submitted: string[];
}

async function mountApp(columns: number, rows: number, extra: Partial<ChatTuiController> = {}): Promise<Harness> {
  const terminal = new Terminal({ cols: columns, rows, scrollback: 5000, allowProposedApi: true, convertEol: true });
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
    ...extra,
  };
  const instance = inkRender(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    { stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, stderr: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false }
  );
  cleanups.push(() => { instance.unmount(); instance.cleanup(); terminal.dispose(); });
  await vi.waitFor(() => expect(terminalText(terminal)).toContain("Ask anything"));
  return { terminal, stdout, stdin, handlers: () => handlers!, submitted };
}

/** Type a prompt and press Enter, the way the user starts the turn (the `❯ …` line lands in the transcript). */
async function submitPrompt(harness: Harness, prompt: string): Promise<void> {
  harness.stdin.type(prompt);
  await pause(60);
  harness.stdin.type("\r");
  await vi.waitFor(() => expect(harness.submitted).toContain(prompt));
}

/** Stream `text[from, to)` in provider-sized chunks, a few ms apart. */
async function streamText(harness: Harness, text: string, from: number, to: number): Promise<void> {
  for (let at = from; at < Math.min(to, text.length); at += 8) {
    harness.handlers().onStreamDelta(text.slice(at, Math.min(at + 8, to)));
    await pause(6);
  }
}

/** Settle the turn, then repaint the live region a few times (the real App adds `ctx N%` after a turn). */
async function settleTurn(harness: Harness): Promise<void> {
  harness.handlers().onStreamEnd();
  harness.handlers().onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
  await pause(300);
  for (let tick = 1; tick <= 3; tick += 1) {
    harness.handlers().onStatus({ contextUsed: tick * 3_000, contextMax: 100_000 });
    await pause(120);
  }
}

/** The rows currently on screen (the viewport below the scrollback). */
function viewport(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  return Array.from({ length: terminal.rows }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? "").join("\n");
}

function lastLines(text: string, count = 14): string {
  return text.split("\n").filter((line) => line.trim().length > 0).slice(-count).join("\n");
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("live streaming region vs. the terminal height (F16)", () => {
  for (const rows of [30, 40]) {
    it(`a code answer taller than a ${rows}-row terminal keeps its last line after the turn settles`, async () => {
      const columns = 100;
      const terminal = new Terminal({ cols: columns, rows, scrollback: 5000, allowProposedApi: true, convertEol: true });
      const stdout = new TerminalStdout(columns, rows, terminal);
      let handlers: TuiEventHandlers | undefined;
      const controller: ChatTuiController = {
        start(h) { handlers = h; h.onStatus({ statusLabel: "ready", busy: false }); },
        stop() { handlers = undefined; },
        submit() {},
        interrupt() {},
        resolveApproval() {},
      };
      const instance = inkRender(
        <ChatApp
          controller={controller}
          initialStatus={STATUS}
          columns={columns}
          rows={rows}
          keymapStore={{ load: () => ({}), save: () => {} }}
          detectReusableLogins={() => []}
        />,
        { stdout: stdout as unknown as NodeJS.WriteStream, stdin: new QuietStdin() as unknown as NodeJS.ReadStream, stderr: stdout as unknown as NodeJS.WriteStream, exitOnCtrlC: false, patchConsole: false }
      );
      cleanups.push(() => { instance.unmount(); instance.cleanup(); terminal.dispose(); });
      await vi.waitFor(() => expect(terminalText(terminal)).toContain("Ask anything"));

      handlers!.onStatus({ busy: true, statusLabel: "thinking" });
      // Stream it the way a provider does: small chunks, a few ms apart (the mock paces 3 ms a char).
      for (let at = 0; at < CODE_ANSWER.length; at += 6) {
        handlers!.onStreamDelta(CODE_ANSWER.slice(at, at + 6));
        await pause(8);
      }
      handlers!.onStreamEnd();
      handlers!.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
      await pause(300);
      // The settled session keeps repainting its live region (the real one adds `ctx N%` to the status
      // bar after the turn); each repaint must erase exactly the rows it painted, never a transcript row.
      for (let tick = 1; tick <= 3; tick += 1) {
        handlers!.onStatus({ contextUsed: tick * 3_000, contextMax: 100_000 });
        await pause(120);
      }

      const text = terminalText(terminal);
      expect(text).toContain("const v29 = 29 * 2;");
      expect(text, text.split("\n").filter((line) => line.trim().length > 0).slice(-12).join("\n")).toMatch(/^ *Done\.$/m);
      // The root cause, witnessed directly: Ink only clears the whole screen when a frame of the
      // repainting region reached the terminal height. That must never happen.
      expect(stdout.written).not.toContain("\u001B[2J");
    }, 20_000);
  }

  // Reviewer repro (F16 follow-up): the chrome below the live block GROWS mid-stream. Ink paints the
  // commit that mounts the slash menu / the pasted draft / the approval card on the leading edge of its
  // render throttle — before any effect can shrink the live block — so that one frame used to be
  // taller than the terminal: a clear-screen, and the `❯ …` prompt line erased from the transcript.
  it("the slash menu and a multi-line paste opened mid-stream never push the live region past a 30-row terminal", async () => {
    const harness = await mountApp(110, 30);
    await submitPrompt(harness, "show me the long answer");
    const writtenBefore = harness.stdout.written.length;
    const third = Math.floor(LONG_ANSWER.length / 3);
    await streamText(harness, LONG_ANSWER, 0, third);
    harness.stdin.type("/"); // opens the slash menu under the composer
    await streamText(harness, LONG_ANSWER, third, third + 400);
    expect(viewport(harness.terminal), "the slash menu is open mid-stream").toMatch(/Enter chooses · .*Esc back/u);
    harness.stdin.type(ESC);
    await pause(80);
    harness.stdin.type("\u0015"); // Ctrl-U clears the draft
    await streamText(harness, LONG_ANSWER, third + 400, 2 * third);
    harness.stdin.type(PASTE); // a 4-line bracketed paste lands in the composer
    await streamText(harness, LONG_ANSWER, 2 * third, 2 * third + 400);
    expect(viewport(harness.terminal), "the pasted draft is in the composer mid-stream").toContain("fourth pasted line");
    for (let i = 0; i < 4; i += 1) harness.stdin.type("\u0015");
    await streamText(harness, LONG_ANSWER, 2 * third + 400, LONG_ANSWER.length);
    await settleTurn(harness);

    // Soft: a regression reports every symptom at once (the clear-screen AND the lost prompt line).
    const text = terminalText(harness.terminal);
    expect.soft(harness.stdout.written.slice(writtenBefore), "Ink cleared the screen: a frame reached the terminal height").not.toContain("\u001B[2J");
    expect.soft(text, lastLines(text)).toMatch(/^ *(?:❯ )?show me the long answer *│?$/m);
    expect.soft(text, lastLines(text)).toMatch(/^ *Done\.$/m);
  }, 30_000);

  it("an approval card raised while tools and a tall answer are live keeps a 24-row terminal intact", async () => {
    const harness = await mountApp(80, 24);
    await submitPrompt(harness, "run the tools");
    const writtenBefore = harness.stdout.written.length;
    const h = harness.handlers();
    h.onTool({ id: "t1", name: "shell", state: "running", detail: "ls -la" });
    await pause(40);
    h.onTool({ id: "t2", name: "read", state: "running", detail: "src/index.ts" });
    await streamText(harness, LONG_ANSWER, 0, 900);
    h.onApproval({ id: "ap-1", command: "rm -rf ./build && echo rebuilt", risk: "high", factor: "destructive shell command", detail: "removes the build directory" });
    await pause(250);
    expect(viewport(harness.terminal), "the approval card is up").toContain("rm -rf ./build && echo rebuilt");
    h.onApprovalResolved?.("ap-1");
    h.onTool({ id: "t1", name: "shell", state: "ok", detail: "ls -la", summary: "ok" });
    h.onTool({ id: "t2", name: "read", state: "ok", detail: "src/index.ts", summary: "ok" });
    await streamText(harness, LONG_ANSWER, 900, LONG_ANSWER.length);
    await settleTurn(harness);

    const text = terminalText(harness.terminal);
    expect.soft(harness.stdout.written.slice(writtenBefore), "Ink cleared the screen: a frame reached the terminal height").not.toContain("\u001B[2J");
    expect.soft(text, lastLines(text)).toMatch(/^ *(?:❯ )?run the tools *│?$/m);
    expect.soft(text, lastLines(text)).toMatch(/^ *Done\.$/m);
  }, 30_000);
});

// A draft taller than the terminal scrolls inside the composer. Its row budget comes from the measured
// layout, so whatever else sits in the region (a menu the composer opens, the queue preview above it)
// shrinks the draft instead of pushing the composer's top border above the frame.
describe("a tall draft with the caret on its top row (composer row budget)", () => {
  const LINES = Array.from({ length: 30 }, (_, i) => `draft line ${String(i + 1).padStart(2, "0")}`);

  async function typeTallDraftCaretOnTop(harness: Harness): Promise<void> {
    for (const [i, line] of LINES.entries()) {
      harness.stdin.type(line);
      await pause(10);
      if (i < LINES.length - 1) {
        harness.stdin.type("\n"); // Ctrl-J: a newline in the draft
        await pause(10);
      }
    }
    await vi.waitFor(() => expect(viewport(harness.terminal)).toContain("draft line 30"));
    for (let i = 0; i < LINES.length - 1; i += 1) {
      harness.stdin.type(`${ESC}[A`);
      await pause(10);
    }
    await vi.waitFor(() => expect(viewport(harness.terminal)).toContain("draft line 01"));
  }

  /** The row above the draft's first line is the composer's top border. */
  function expectTopBorderAbove(screen: string, firstLine: string): void {
    const lines = screen.split("\n");
    const at = lines.findIndex((line) => line.includes(firstLine));
    expect(at, screen).toBeGreaterThan(0);
    const above = lines[at - 1]?.includes("goes out next") ? at - 2 : at - 1;
    expect(lines[above], screen).toMatch(/^\s*─/);
  }

  it("opening the @ menu keeps the composer's top border and the caret row on screen", async () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({ name: `file-${i + 1}.ts`, kind: "file" as const }));
    const harness = await mountApp(80, 24, { listPathEntries: async () => entries });
    const writtenBefore = harness.stdout.written.length;
    await typeTallDraftCaretOnTop(harness);
    harness.stdin.type(" @");
    await vi.waitFor(() => {
      const screen = viewport(harness.terminal);
      expect(screen).toContain("file-1.ts");
      expectTopBorderAbove(screen, "draft line 01 @");
    });
    expect(harness.stdout.written.slice(writtenBefore), "Ink cleared the screen").not.toContain("\u001B[2J");
  }, 30_000);

  it("a queued follow-up above the composer keeps the composer's top border on screen", async () => {
    const harness = await mountApp(80, 24);
    await submitPrompt(harness, "first job");
    harness.stdin.type("queued follow-up");
    await pause(60);
    harness.stdin.type("\r");
    await vi.waitFor(() => expect(viewport(harness.terminal)).toContain("↳ queued follow-up"));
    await typeTallDraftCaretOnTop(harness);
    await vi.waitFor(() => {
      const screen = viewport(harness.terminal);
      expect(screen).toContain("↳ queued follow-up");
      expectTopBorderAbove(screen, "draft line 01");
    });
  }, 30_000);
});
