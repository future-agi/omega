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

import { Box, Text, render as inkRender, useStdout, type DOMElement } from "ink";
import { Terminal } from "@xterm/headless";
import { useRef, type ReactElement } from "react";
import { OutputMaskStream } from "../../output-mask-stream.js";
import { ChatApp } from "./App.js";
import { HardwareCursor } from "./components/HardwareCursor.js";
import { suspendTuiToShell } from "./suspend-to-shell.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

/**
 * While the chat runs, the terminal's cursor stands in the input, where East Asian input shows its candidates.
 * Whatever writes next, when the chat ends or is stopped or an editor opens, must start on a clean line below the
 * last frame: it used to start in the input and land on the old text.
 */
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const COLUMNS = 40;
const ROWS = 12;
const ESC = String.fromCharCode(27);

/** A terminal behind the output mask of the CLI, which holds back letters and digits at the end of a write. */
class MaskedStdout extends EventEmitter {
  readonly isTTY = true;
  readonly columns = COLUMNS;
  readonly rows = ROWS;
  readonly terminal = new Terminal({
    cols: COLUMNS,
    rows: ROWS,
    scrollback: 1000,
    allowProposedApi: true,
    convertEol: true,
  });
  shown = "";
  private readonly mask = new OutputMaskStream({
    always: [],
    triggers: [],
    gated: () => [],
    candidateRuns: true,
    placeholder: "[redacted]",
  });
  get holding(): boolean {
    return this.mask.holding;
  }
  constructor() {
    super();
    cleanups.push(() => this.terminal.dispose());
    this.direct("before the chat\r\n");
  }
  write = (chunk: string): boolean => {
    const out = this.mask.push(Buffer.from(chunk, "utf8").toString("latin1"));
    this.direct(Buffer.from(out, "latin1").toString("utf8"));
    return true;
  };
  /** Past the mask, as another program or a write to the file descriptor. */
  direct(text: string): void {
    this.shown += text;
    this.terminal.write(text);
  }
  /** Everything the terminal holds, scrollback included, without the empty rows at the end. */
  async text(): Promise<string[]> {
    await new Promise<void>((resolve) => this.terminal.write("", resolve));
    const { active } = this.terminal.buffer;
    const lines = Array.from(
      { length: active.length },
      (_, y) => active.getLine(y)?.translateToString(true) ?? "",
    );
    while (lines.at(-1) === "") lines.pop();
    return lines;
  }
}

/** Ink options for a render onto `stdout`. */
const onto = (stdout: MaskedStdout, stdin?: EventEmitter) => ({
  stdout: stdout as unknown as NodeJS.WriteStream,
  stderr: stdout as unknown as NodeJS.WriteStream,
  ...(stdin !== undefined ? { stdin: stdin as unknown as NodeJS.ReadStream } : {}),
  exitOnCtrlC: false,
  patchConsole: false,
});

/** A frame of `height` rows with the input on its third row from the end, as the chat draws it. */
const frameRows = (height: number): string[] => [
  ...Array.from({ length: height - 3 }, (_, i) => `row ${i + 1}`),
  "› draft",
  "a hint",
  "the status line",
];
let holdFrames: (held: boolean) => void = () => {};
function Frame({
  height,
  cursor,
}: {
  readonly height: number;
  readonly cursor: boolean;
}): ReactElement {
  const input = useRef<DOMElement>(null);
  ({ holdFrames } = useStdout());
  return (
    <Box flexDirection="column">
      {frameRows(height).map((row) => (
        <Box key={row} ref={row === "› draft" ? input : null}>
          <Text>{row}</Text>
        </Box>
      ))}
      {cursor ? <HardwareCursor anchor={input} column={7} /> : null}
    </Box>
  );
}

const HEIGHTS: readonly (readonly [string, number, boolean])[] = [
  ["a short frame", 5, true],
  ["a frame one row short of the terminal", ROWS - 1, true],
  ["a frame that fills the terminal", ROWS, true],
  ["a frame taller than the terminal", ROWS + 4, true],
  ["a short frame without the cursor option", 5, false],
  ["a frame that fills the terminal without the cursor option", ROWS, false],
];

async function mountFrame(height: number, cursor: boolean) {
  const stdout = new MaskedStdout();
  const instance = inkRender(<Frame height={height} cursor={cursor} />, onto(stdout));
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
  });
  await vi.waitFor(async () => {
    expect((await stdout.text()).at(-1)).toBe("the status line");
    if (cursor) expect(stdout.terminal.buffer.active.cursorX).toBe(7);
  });
  return { stdout, instance };
}

describe("whatever writes after the last frame", () => {
  it.each(HEIGHTS)("starts below it when the chat ends: %s", async (_, height, cursor) => {
    const { stdout, instance } = await mountFrame(height, cursor);
    const before = await stdout.text();
    instance.unmount();
    stdout.direct("session saved\r\n$ next");
    expect(await stdout.text()).toEqual([...before, "session saved", "$ next"]);
    expect(before.slice(-height)).toEqual(frameRows(height));
    expect(stdout.shown.lastIndexOf(`${ESC}[?25h`)).toBeGreaterThan(
      stdout.shown.lastIndexOf(`${ESC}[?25l`),
    );
  });

  it.each(HEIGHTS)("starts below it when the chat is stopped: %s", async (_, height, cursor) => {
    const { stdout } = await mountFrame(height, cursor);
    const before = await stdout.text();
    vi.spyOn(process, "kill").mockReturnValue(true); // the stop itself
    const atStop = vi.fn(() => stdout.direct("[1]+  Stopped\r\n$ next"));
    const { kill } = process;
    suspendTuiToShell({
      stdout: { isTTY: true, write: (text: string) => stdout.direct(text) },
      isRawModeSupported: true,
      setRawMode: () => {},
      holdFrames,
      onResume: () => {},
      canResume: () => true,
      process: {
        prependOnceListener: () => {},
        kill: (pid, signal) => {
          atStop();
          return kill(pid, signal);
        },
      },
    });
    expect(atStop).toHaveBeenCalledOnce();
    expect(await stdout.text()).toEqual([...before, "[1]+  Stopped", "$ next"]);
  });

  it("leaves the cursor in the input while the chat runs, also in a frame that fills the terminal", async () => {
    for (const height of [5, ROWS - 1, ROWS, ROWS + 4]) {
      const { stdout } = await mountFrame(height, true);
      const { active } = stdout.terminal.buffer;
      expect(active.getLine(active.baseY + active.cursorY)?.translateToString(true)).toBe(
        "› draft",
      );
    }
  });

  it("has it there again when the chat is back from the shell, and when the box comes back, before any key", async () => {
    for (const height of [5, ROWS - 1, ROWS]) {
      const { stdout, instance } = await mountFrame(height, true);
      const isInInput = async (): Promise<void> => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await stdout.text();
        const { active } = stdout.terminal.buffer;
        expect(active.getLine(active.baseY + active.cursorY)?.translateToString(true)).toBe("› draft");
        expect(active.cursorX, String(height)).toBe(7);
      };
      for (const wentOn of process.listeners("SIGCONT")) wentOn("SIGCONT");
      await isInInput();
      instance.rerender(<Frame height={height} cursor={false} />);
      await new Promise((resolve) => setTimeout(resolve, 100));
      instance.rerender(<Frame height={height} cursor />);
      await isInInput();
    }
  });

  it("has it in a box that comes whole, when nothing is drawn after that", async () => {
    function WholeBox(): ReactElement {
      const words = useRef<DOMElement>(null);
      return (
        <Box paddingLeft={3}>
          <HardwareCursor anchor={words} column={2} />
          <Box ref={words}><Text>draft</Text></Box>
        </Box>
      );
    }
    const stdout = new MaskedStdout();
    const instance = inkRender(<Text>a question</Text>, onto(stdout));
    cleanups.push(() => { instance.unmount(); instance.cleanup(); });
    await vi.waitFor(async () => expect((await stdout.text()).at(-1)).toBe("a question"));
    instance.rerender(<WholeBox />);
    await vi.waitFor(async () => expect((await stdout.text()).at(-1)).toBe("   draft"));
    await vi.waitFor(() => expect(stdout.terminal.buffer.active.cursorX).toBe(5));
  });
});

/** A TTY-shaped stdin the test types into: Ink pulls each chunk with `read()` after a `readable` event. */
class KeyStdin extends EventEmitter {
  readonly isTTY = true;
  private pending: string | null = null;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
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

describe("the output mask, which holds back letters and digits at the end of a write", () => {
  it("holds back nothing of a frame, nor of what the terminal gets when the chat ends", async () => {
    const { stdout, instance } = await mountFrame(5, true);
    expect(stdout.shown.lastIndexOf(`${ESC}[?2026l`)).toBeGreaterThan(
      stdout.shown.lastIndexOf(`${ESC}[?2026h`),
    );
    expect(stdout.holding).toBe(false);
    instance.unmount();
    expect(stdout.holding).toBe(false);
  });
});

describe("the editor for the draft (Ctrl-G)", () => {
  it("writes below the chat, and the chat is whole again after it", async () => {
    const stdout = new MaskedStdout();
    const stdin = new KeyStdin();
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
    let during: string[] = [];
    const instance = inkRender(
      <ChatApp
        controller={controller}
        initialStatus={{
          model: "sim-model",
          sandbox: true,
          turn: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          costPriced: false,
          bgTasks: 0,
          busy: false,
          statusLabel: "ready",
        }}
        columns={COLUMNS}
        rows={ROWS}
        keymapStore={{ load: () => ({}), save: () => {} }}
        detectReusableLogins={() => []}
        editInEditor={async (draft: string) => {
          stdout.write("the editor\n");
          handlers?.onStatus({ statusLabel: "busy elsewhere", busy: false });
          await new Promise((resolve) => setTimeout(resolve, 100));
          during = await stdout.text();
          return `${draft} edited`;
        }}
      />,
      onto(stdout, stdin),
    );
    cleanups.push(() => {
      instance.unmount();
      instance.cleanup();
    });
    await vi.waitFor(async () => expect((await stdout.text()).join("\n")).toContain("Ask anything"));
    stdin.type("hello");
    await vi.waitFor(async () => expect((await stdout.text()).join("\n")).toMatch(/^[ ❯]*hello/mu));
    stdin.type("\u0007");
    await vi.waitFor(async () =>
      expect((await stdout.text()).join("\n")).toMatch(/^[ ❯]*hello edited/mu),
    );
    expect(during.at(-1)).toBe("the editor");
    expect(during.findIndex((row) => /^[ ❯]*hello/u.test(row))).toBeGreaterThan(-1);
    expect((await stdout.text()).join("\n")).not.toContain("the editor");
  });
});
