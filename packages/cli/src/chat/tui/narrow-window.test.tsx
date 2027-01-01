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
  detectReusableLoginEntries: () => [],
}));

import { Terminal } from "@xterm/headless";
import { Box, Text, render as inkRender, useCursor, useStdout, type DOMElement } from "ink";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { ChatApp } from "./App.js";
import { HardwareCursor } from "./components/HardwareCursor.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

/**
 * What a terminal does with its rows and its cursor when the window becomes narrower: it wraps them and keeps the
 * cursor on its text (tmux, for one), it wraps them and keeps the cursor on its row of the window (xterm.js), or it
 * cuts them off.
 */
type Terminals = "cursor on its text" | "cursor on its row" | "no wrapping";

/**
 * Most terminals wrap the rows they show when the window becomes narrower, so the last frame then takes more rows than
 * were written. The next frame must take its place all the same: nothing old below it, and no answer above it gone.
 */
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const ROWS = 24;
/** More answers than the window has rows. */
const ABOVE = Array.from({ length: 30 }, (_, i) => `answer ${i + 1}`);

class ResizableStdout extends EventEmitter {
  readonly isTTY = true;
  readonly rows = ROWS;
  readonly terminal: Terminal;
  written = "";
  constructor(
    public columns: number,
    private readonly kind: Terminals,
  ) {
    super();
    this.terminal = new Terminal({
      cols: columns,
      rows: ROWS,
      scrollback: 1000,
      // With this setting it leaves its rows as they are when the window changes.
      ...(kind === "no wrapping"
        ? { windowsPty: { backend: "conpty", buildNumber: 19000 } as const }
        : {}),
      allowProposedApi: true,
      convertEol: true,
    });
    cleanups.push(() => this.terminal.dispose());
    this.write(ABOVE.map((row) => `${row}\n`).join(""));
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    this.written += chunk;
    return true;
  };
  private flushed(): Promise<void> {
    return new Promise((resolve) => this.terminal.write("", resolve));
  }
  /** The window changes first; the program hears of it later. */
  async resizeWindow(columns: number): Promise<void> {
    await this.flushed();
    const { active } = this.terminal.buffer;
    const at = active.cursorX;
    const row = (y: number): string =>
      active
        .getLine(active.baseY + y)
        ?.translateToString(true)
        .slice(0, 12) ?? "";
    const text = row(active.cursorY);
    this.terminal.resize(columns, ROWS);
    if (this.kind !== "cursor on its text" || text === "") return;
    for (let y = ROWS - 1; y >= 0; y -= 1) {
      if (row(y) !== text) continue;
      this.write(`${String.fromCharCode(27)}[${y + 1};${at + 1}H`);
      await this.flushed();
      return;
    }
  }
  tellProgram(): void {
    this.columns = this.terminal.cols;
    this.emit("resize");
  }
  async text(): Promise<string[]> {
    await this.flushed();
    const { active } = this.terminal.buffer;
    const lines = Array.from(
      { length: active.length },
      (_, y) => active.getLine(y)?.translateToString(true) ?? "",
    );
    while (lines.at(-1) === "") lines.pop();
    return lines;
  }
}

const DRAFT = "❯ draft";
const frameRows = (status: string): string[] => [
  "a menu row that is as long as the window was before it became narrow, 日本語 👩‍💻",
  "─".repeat(80),
  DRAFT,
  "─".repeat(80),
  "a hint that is as long as the window was before it became narrow, or longer",
  `${status}, and what else the status line says about the model and the tokens`,
];

function Frame({
  status,
  cursor,
  list = 0,
}: {
  readonly status: string;
  readonly cursor: boolean;
  readonly list?: number;
}): ReactElement {
  const input = useRef<DOMElement>(null);
  const { stdout } = useStdout();
  const [, setColumns] = useState(stdout.columns);
  useEffect(() => {
    const resized = (): void => setColumns(stdout.columns); // as the chat does
    stdout.on("resize", resized);
    return () => void stdout.off("resize", resized);
  }, [stdout]);
  return (
    <Box flexDirection="column">
      {Array.from({ length: list }, (_, i) => (
        <Text key={`list ${i}`}>list entry {i + 1}</Text>
      ))}
      {frameRows(status).map((row, y) => (
        <Box key={y} ref={row === DRAFT ? input : null}>
          <Text wrap="truncate">{row}</Text>
        </Box>
      ))}
      {cursor ? <HardwareCursor anchor={input} column={7} /> : null}
    </Box>
  );
}

async function mountFrame(
  columns: number,
  cursor: boolean,
  kind: Terminals,
  Stdout = ResizableStdout,
) {
  const stdout = new Stdout(columns, kind);
  const stream = stdout as unknown as NodeJS.WriteStream;
  const instance = inkRender(<Frame status="ready" cursor={cursor} />, {
    stdout: stream,
    stderr: stream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
  });
  await vi.waitFor(async () => {
    expect((await stdout.text()).at(-1)).toMatch(/^ready/u);
    if (cursor) expect(stdout.terminal.buffer.active.cursorX).toBe(7);
  });
  return { stdout, instance };
}

/** The rows of the terminal once nothing is written to it any more. */
async function settled(stdout: ResizableStdout): Promise<string[]> {
  for (let last = ""; ; ) {
    const rows = await stdout.text();
    if (rows.join("\n") === last) return rows;
    last = rows.join("\n");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** The frame is whole and last, the answers above it are untouched, and the cursor is in the input. */
async function expectWhole(stdout: ResizableStdout, cursor: boolean): Promise<string[]> {
  const rows = await settled(stdout);
  const start = (row: string): string => row.slice(0, 5);
  const frame = frameRows("ready").map(start);
  expect(rows.slice(0, ABOVE.length)).toEqual(ABOVE);
  expect(rows.slice(-frame.length).map(start)).toEqual(frame);
  // Rows of the old frame may stay above the new one, as they do without the cursor, but none from below the input.
  const between = rows.slice(ABOVE.length, -frame.length);
  expect(between.join("\n")).not.toMatch(/a hint|ready|status line/u);
  if (cursor) {
    const { active } = stdout.terminal.buffer;
    expect(active.cursorX).toBe(7);
    expect(active.getLine(active.baseY + active.cursorY)?.translateToString(true)).toBe(DRAFT);
  }
  return between;
}

describe.each([
  ["cursor on its text", true],
  ["cursor on its row", true],
  ["no wrapping", true],
  ["cursor on its row", false],
  ["no wrapping", false],
] as const)("a window that becomes narrower (%s, cursor option %s)", (kind, cursor) => {
  it.each([[80], [70], [41]])("from 110 to %i columns", async (columns) => {
    const { stdout } = await mountFrame(110, cursor, kind);
    await stdout.resizeWindow(columns);
    stdout.tellProgram();
    const between = await expectWhole(stdout, cursor);
    if (kind === "no wrapping") expect(between).toEqual([]);
  });

  it("in several quick steps, and wider again", async () => {
    const { stdout } = await mountFrame(110, cursor, kind);
    for (const columns of [97, 80, 66]) await stdout.resizeWindow(columns);
    stdout.tellProgram();
    for (const columns of [58, 44, 90]) {
      await stdout.resizeWindow(columns);
      stdout.tellProgram();
    }
    await expectWhole(stdout, cursor);
  });

  it("while an answer is running: a frame comes before the chat hears of the new width", async () => {
    const { stdout, instance } = await mountFrame(110, cursor, kind);
    await stdout.resizeWindow(60);
    instance.rerender(<Frame status="working" cursor={cursor} />);
    await settled(stdout);
    stdout.tellProgram();
    const rows = await settled(stdout);
    expect(rows.slice(0, ABOVE.length)).toEqual(ABOVE);
    expect(rows.at(-1)).toMatch(/^working/u);
  });
});

/** A terminal says its size whenever it is asked, also before it has told the program of a new one. */
class AskableStdout extends ResizableStdout {
  _refreshSize(): void {
    if (this.columns !== this.terminal.cols) this.tellProgram();
  }
}

describe.each([
  ["cursor on its text", true],
  ["cursor on its row", true],
  ["no wrapping", true],
  ["cursor on its row", false],
] as const)(
  "a frame that is drawn before the program was told of a narrower window (%s, cursor option %s)",
  (kind, cursor) => {
    it.each([[80], [60], [41]])(
      "stands where it stands when it was told in time: %i columns",
      async (columns) => {
        const after = async (isTold: boolean): Promise<string[]> => {
          const { stdout, instance } = await mountFrame(110, cursor, kind, AskableStdout);
          await stdout.resizeWindow(columns);
          if (isTold) stdout.tellProgram();
          instance.rerender(<Frame status="working" cursor={cursor} />);
          await new Promise((resolve) => setTimeout(resolve, 250));
          await settled(stdout);
          if (!isTold) stdout.tellProgram(); // the signal comes at last
          return settled(stdout);
        };
        const rows = await after(false);
        expect(rows.at(-1)).toMatch(/^working/u);
        expect(rows).toEqual(await after(true));
      },
    );
  },
);

it.each([true, false])(
  "a list above the input that closes takes no answer with it (cursor option %s)",
  async (cursor) => {
    const { stdout, instance } = await mountFrame(110, cursor, "cursor on its text");
    instance.rerender(<Frame status="ready" cursor={cursor} list={14} />);
    expect((await settled(stdout)).join("\n")).toContain("list entry 14");
    instance.rerender(<Frame status="ready" cursor={cursor} />);
    expect(await expectWhole(stdout, cursor)).toEqual([]);
  },
);

function CursorBelow(): ReactElement {
  useCursor().setCursorPosition({ x: 0, y: 20 });
  return <Text>two rows{"\n"}and no more</Text>;
}

it("takes no answer with it when the cursor was asked for below the frame", async () => {
  const stdout = new ResizableStdout(110, "cursor on its text");
  const stream = stdout as unknown as NodeJS.WriteStream;
  const instance = inkRender(<CursorBelow />, {
    stdout: stream,
    stderr: stream,
    patchConsole: false,
  });
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
  });
  await settled(stdout);
  instance.rerender(<Text>the next frame</Text>);
  expect(await settled(stdout)).toEqual([...ABOVE, "the next frame"]);
});

it("never erases down from the first column: tmux would copy the window to its scrollback each time", async () => {
  const { stdout, instance } = await mountFrame(110, true, "cursor on its text");
  instance.rerender(<Frame status="working" cursor />);
  await stdout.resizeWindow(80);
  stdout.tellProgram();
  await settled(stdout);
  expect(stdout.written).toContain("\u001B[J");
  expect(stdout.written).not.toContain("\u001B[1G\u001B[J");
});

it("keeps the cursor in the input in the first frame it draws for a new width", async () => {
  const { stdout } = await mountFrame(110, true, "cursor on its text");
  await stdout.resizeWindow(80);
  stdout.written = "";
  stdout.tellProgram();
  await vi.waitFor(() => expect(stdout.written).toContain("ready"));
  expect(stdout.written.lastIndexOf("\u001B[?25h")).toBeGreaterThan(
    stdout.written.lastIndexOf("ready"),
  );
});

/** A TTY-shaped stdin nobody types into. */
class QuietStdin extends EventEmitter {
  readonly isTTY = true;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  read(): null {
    return null;
  }
}

describe("the chat in a window full of answers that becomes narrower", () => {
  it.each([
    ["cursor on its text", "xterm"],
    ["cursor on its text", "vscode"],
    ["cursor on its row", "xterm"],
    ["cursor on its row", "vscode"],
    ["no wrapping", "xterm"],
    ["no wrapping", "vscode"],
  ] as const)(
    "keeps the answers and draws one input box (%s, TERM_PROGRAM %s)",
    async (kind, program) => {
      const stdout = new ResizableStdout(110, kind);
      let handlers: TuiEventHandlers | undefined;
      const controller: ChatTuiController = {
        start(h) {
          handlers = h;
        },
        stop() {},
        submit() {},
        interrupt() {},
        resolveApproval() {},
      };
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
          onboarding={false}
          env={{ TERM_PROGRAM: program }}
          keymapStore={{ load: () => ({}), save: () => {} }}
          detectReusableLogins={() => []}
        />,
        {
          stdout: stdout as unknown as NodeJS.WriteStream,
          stderr: stdout as unknown as NodeJS.WriteStream,
          stdin: new QuietStdin() as unknown as NodeJS.ReadStream,
          exitOnCtrlC: false,
          patchConsole: false,
        },
      );
      cleanups.push(() => {
        instance.unmount();
        instance.cleanup();
      });
      const all = async (): Promise<string> => (await stdout.text()).join("\n");
      await vi.waitFor(async () => expect(await all()).toContain("Ask anything"), 5_000);
      for (let i = 1; i <= 12; i += 1) {
        handlers?.onMessage({ id: `a${i}`, role: "assistant", text: `reply number ${i} is here` });
      }
      await vi.waitFor(async () => expect(await all()).toContain("reply number 12 is here"), 5_000);
      await settled(stdout);
      for (const columns of [100, 80, 70]) {
        await stdout.resizeWindow(columns);
        stdout.tellProgram();
        const text = (await settled(stdout)).join("\n");
        for (let i = 1; i <= 12; i += 1) {
          expect(text.split(`reply number ${i} is here`), `reply ${i} at ${columns}`).toHaveLength(
            2,
          );
        }
        // A terminal that keeps the cursor on its row leaves an old input row above the new box: going up for it could
        // take an answer in the others.
        if (kind !== "cursor on its row") expect(text.split("Ask anything")).toHaveLength(2);
        expect(text.split("sim-model")).toHaveLength(2);
      }
      // The next step comes before the chat has drawn itself for the one before.
      for (const columns of [68, 66, 64, 62, 60, 58, 56, 54, 52, 50]) {
        await stdout.resizeWindow(columns);
        stdout.tellProgram();
      }
      const text = (await settled(stdout)).join("\n");
      for (let i = 1; i <= 12; i += 1) expect(text).toContain(`reply number ${i} is here`);
      expect(text.split("sim-model")).toHaveLength(2);
    },
    20_000,
  );
});
