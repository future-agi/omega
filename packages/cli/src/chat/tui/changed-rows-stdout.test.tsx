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

import { Box, Static, Text, render as inkRender } from "ink";
import { Terminal } from "@xterm/headless";
import type { ReactElement } from "react";
import { ChatApp } from "./App.js";
import { changedRowsStdout, sendChangedRows } from "./changed-rows-stdout.js";
import { ApprovalOverlay } from "./components/ApprovalOverlay.js";
import { MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS } from "./components/McpToolsChecklistOverlay.js";
import { WorkingIndicator } from "./components/WorkingIndicator.js";
import type { LiveActivitySource } from "./components/WorkingIndicator.js";
import { defaultTuiTheme } from "./theme.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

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

class ScreenStdout extends EventEmitter {
  readonly isTTY: boolean = true;
  readonly terminal: Terminal;
  written = "";
  bytesWritten = 0;
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
    this.terminal = new Terminal({
      cols: columns,
      rows,
      scrollback: 5000,
      allowProposedApi: true,
      convertEol: true,
    });
    cleanups.push(() => this.terminal.dispose());
  }
  write = (chunk: string): boolean => {
    this.written += chunk;
    this.bytesWritten += Buffer.byteLength(chunk);
    this.terminal.write(chunk);
    return true;
  };
  resizeTo(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    this.terminal.resize(columns, rows);
    this.emit("resize");
  }
  take(): string {
    const { written } = this;
    this.written = "";
    return written;
  }
  /** Another program writes to the same terminal: nothing of that passes this stream. */
  writeByAnotherProgram(text: string): void {
    this.terminal.write(text);
  }
  async screen(): Promise<string> {
    await new Promise<void>((resolve) => this.terminal.write("", resolve));
    const { active } = this.terminal.buffer;
    return Array.from(
      { length: this.rows },
      (_, y) => active.getLine(active.baseY + y)?.translateToString(true) ?? "",
    ).join("\n");
  }
  /** Every row, the scrollback too, each with the colour and weight of its cells, and where the cursor is. */
  async everything(): Promise<string[]> {
    await new Promise<void>((resolve) => this.terminal.write("", resolve));
    const buffer = this.terminal.buffer.active;
    const rows = Array.from({ length: buffer.length }, (_, y) => {
      const line = buffer.getLine(y);
      return Array.from({ length: this.terminal.cols }, (_, x) => {
        const cell = line?.getCell(x);
        return `${cell?.getChars() || " "}${cell?.getFgColor() ?? ""},${cell?.isBold() ?? ""}`;
      }).join("|");
    });
    return [...rows, `cursor ${buffer.cursorX},${buffer.cursorY + buffer.baseY}`];
  }
}
class QuietStdin extends EventEmitter {
  readonly isTTY = true;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  private pending: string | null = null;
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

function mountTree(
  tree: ReactElement,
  stdout: ScreenStdout,
  { wrapped = true, stdin = new QuietStdin() } = {},
) {
  const stream = stdout as unknown as NodeJS.WriteStream;
  const options = {
    stdout: wrapped ? changedRowsStdout(stream) : stream,
    stderr: stream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
    maxFps: 0,
  };
  const instance = inkRender(tree, options);
  cleanups.push(() => {
    instance.unmount();
    instance.cleanup();
  });
  return instance;
}
/** A live region of a chat that works: frames keep coming, so each may send its changed rows only. */
function mount(stdout: ScreenStdout, wrapped: boolean) {
  cleanups.push(sendChangedRows());
  return mountTree(<Text> </Text>, stdout, { wrapped });
}

function Chat({
  settled,
  live,
  columns,
}: {
  readonly settled: readonly string[];
  readonly live: readonly string[];
  readonly columns: number;
}) {
  return (
    <>
      <Static items={[...settled]}>{(text, index) => <Text key={index}>{text}</Text>}</Static>
      <Box flexDirection="column" width={columns}>
        {live.map((line, y) => (
          <Text
            key={y}
            bold={y % 3 === 0}
            wrap="truncate-end"
            {...(y % 2 === 0 ? { color: "green" } : {})}
          >
            {line}
          </Text>
        ))}
      </Box>
    </>
  );
}
const filled = (columns: number, rows: number): string[] =>
  Array.from({ length: rows }, (_, y) => `row ${y} `.padEnd(columns, "abcdefghij"));

/** A clock that stands still: no rest after a slow frame, however busy the machine. */
const holdClock = (at = 1_000): void => {
  vi.spyOn(performance, "now").mockReturnValue(at);
};

describe("changed rows of the live region", () => {
  it("writes the row that changed and none of the others", () => {
    holdClock();
    const [columns, rows] = [200, 60];
    const stdout = new ScreenStdout(columns, rows);
    const instance = mount(stdout, true);
    const live = filled(columns, 40);
    const draw = (): void =>
      instance.rerender(<Chat settled={[]} live={[...live]} columns={columns} />);
    draw();
    live[37] = "working";
    draw();
    stdout.take();
    for (let step = 0; step < 20; step += 1) {
      live[37] = `working ${step}`;
      draw();
      expect(stdout.written.includes(`working ${step}`)).toBe(true);
    }
    // Twenty short rows, not twenty times 40 rows of 200 cells.
    expect(stdout.take().length).toBeLessThan(20 * 200);
  });

  it("leaves the same screen, scrollback and cursor as writing every row", async () => {
    holdClock();
    let [columns, rows] = [60, 24];
    const plain = new ScreenStdout(columns, rows);
    const wrapped = new ScreenStdout(columns, rows);
    const instances = [mount(plain, false), mount(wrapped, true)];
    const settled: string[] = [];
    let live = filled(columns, 12);
    let seed = 7;
    const pick = (below: number): number => (seed = (seed * 48271) % 2147483647) % below;
    const texts = ["", "短い行 wide", "x".repeat(200), "a b c", "👩‍💻 done", "tail   "];
    for (let step = 0; step < 150; step += 1) {
      for (let edit = 0; edit <= pick(3); edit += 1)
        live[pick(live.length)] = `${texts[pick(texts.length)]} ${pick(100)}`;
      if (step % 7 === 0) live = live.slice(0, 1 + pick(live.length));
      if (step % 5 === 0) live = [...live, ...filled(columns, pick(rows - live.length))];
      if (step % 11 === 0) settled.push(`settled ${step} ${"word ".repeat(pick(40))}`);
      if (step === 60 || step === 100) {
        [columns, rows] = step === 60 ? [90, 30] : [70, 24];
        live = filled(columns, 5);
        for (const stdout of [plain, wrapped]) stdout.resizeTo(columns, rows);
      }
      // Text from outside, as a notification or a warning would write it.
      if (step === 80) for (const stdout of [plain, wrapped]) stdout.write("stray output\n");
      for (const instance of instances)
        instance.rerender(<Chat settled={[...settled]} live={[...live]} columns={columns} />);
      expect(await wrapped.everything(), `step ${step}`).toEqual(await plain.everything());
    }
    expect(wrapped.written.length).toBeLessThan(plain.written.length);
  }, 60_000);

  it("writes every row again after a stop, a resize, output beside the frame and a quarter of a second", () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const [columns, rows] = [60, 24];
    const stdout = new ScreenStdout(columns, rows);
    const instance = mount(stdout, true);
    const live = filled(columns, 6);
    let step = 0;
    const drawnWhole = (): boolean => {
      live[4] = `working ${(step += 1)}`;
      stdout.take();
      instance.rerender(<Chat settled={[]} live={[...live]} columns={columns} />);
      return stdout.take().includes("row 1 ");
    };
    drawnWhole();
    drawnWhole();
    const events: Readonly<Record<string, () => void>> = {
      stop: () => {
        process.emit("SIGCONT", "SIGCONT");
      },
      resize: () => {
        stdout.resizeTo(columns, rows + 1);
      },
      "output beside the frame": () => {
        stdout.write("stray output");
      },
      "a quarter of a second": () => {
        now += 250;
      },
    };
    for (const [name, happen] of Object.entries(events)) {
      drawnWhole(); // the first frame after a resize has no rows to erase, so the one after it is whole too
      expect(drawnWhole(), `before ${name}`).toBe(false);
      happen();
      expect(drawnWhole(), name).toBe(true);
    }
    expect(drawnWhole()).toBe(false);
  });

  it("puts the screen right a quarter of a second after a line of another program", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const [columns, rows] = [60, 24];
    const plain = new ScreenStdout(columns, rows);
    const wrapped = new ScreenStdout(columns, rows);
    const both = [plain, wrapped];
    const instances = [mount(plain, false), mount(wrapped, true)];
    const live = filled(columns, 8);
    let step = 0;
    const draw = (): void => {
      live[6] = `working ${(step += 1)}`;
      for (const instance of instances)
        instance.rerender(<Chat settled={[]} live={[...live]} columns={columns} />);
    };
    draw();
    draw();
    for (const stdout of both) stdout.writeByAnotherProgram("GET /index.html 200\r\n");
    now += 250;
    draw();
    expect(await wrapped.screen()).toBe(await plain.screen());
    expect(await wrapped.screen()).toContain(live.join("\n"));
  });

  it("sends changed rows only while the spinner turns, and the frame that ends that is whole", () => {
    holdClock(); // no time passes here
    const [columns, rows] = [100, 34];
    const stdout = new ScreenStdout(columns, rows);
    const live = filled(columns, 6);
    const now = Date.now();
    const quiet: LiveActivitySource = {
      busySince: now,
      lastDataAt: now,
      statusLabel: "thinking",
      labelSince: now,
      tools: [],
      answerStreaming: false,
      outputChars: 0,
    };
    const instance = mountTree(<Text> </Text>, stdout);
    let step = 0;
    const wholeWith = (line: ReactElement | undefined): boolean => {
      live[4] = `working ${(step += 1)}`;
      stdout.take();
      instance.rerender(
        <>
          <Chat settled={[]} live={[...live]} columns={columns} />
          {line}
        </>,
      );
      expect(stdout.written).toContain(`working ${step}`);
      return stdout.take().includes("row 1 ");
    };
    const turning = <WorkingIndicator theme={defaultTuiTheme} activity={() => quiet} />;
    const ends = {
      "the line is gone": undefined,
      "motion is off": (
        <WorkingIndicator theme={defaultTuiTheme} motion="off" activity={() => quiet} />
      ),
      "the model is silent": (
        <WorkingIndicator
          theme={defaultTuiTheme}
          activity={() => ({ ...quiet, lastDataAt: now - 60_000, busySince: now - 60_000 })}
        />
      ),
    };
    expect(wholeWith(undefined), "no line yet").toBe(true);
    expect(wholeWith(undefined), "still no line").toBe(true);
    for (const [name, line] of Object.entries(ends)) {
      wholeWith(turning);
      expect(wholeWith(turning), `before ${name}`).toBe(false);
      expect(wholeWith(line), name).toBe(true);
      expect(wholeWith(line), `after ${name}`).toBe(true);
    }
  });

  it("writes an open approval card whole with every frame", async () => {
    holdClock();
    const [columns, rows] = [100, 34];
    const stdout = new ScreenStdout(columns, rows);
    const instance = mountTree(<WorkingIndicator theme={defaultTuiTheme} />, stdout);
    const request = {
      id: "one",
      command: "touch real-file",
      risk: "high",
      factor: "writes a file",
    } as const;
    const ask = (pendingCount: number): void =>
      instance.rerender(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          columns={columns}
          rows={rows}
          request={request}
          pendingCount={pendingCount}
          onDecide={() => {}}
        />,
      );
    ask(2);
    ask(3);
    const card = (await stdout.screen()).split("\n");
    const at = card.findIndex((row) => row.includes("touch real-file"));
    expect(at).toBeGreaterThan(0);
    stdout.writeByAnotherProgram(
      `${"\u001b"}7${"\u001b"}[${at + 1};3H${"ls -la".padEnd(40)}${"\u001b"}8`,
    );
    expect(await stdout.screen()).not.toContain("touch real-file");
    ask(4);
    expect(await stdout.screen()).toContain("touch real-file");
  });

  it.each([
    ["an idle chat", false],
    ["a running turn", true],
  ])(
    "shows the tool list as it is after a line of another program between two quick keys, over %s",
    async (_name, busy) => {
      const [columns, rows] = [100, 40];
      const stdout = new ScreenStdout(columns, rows);
      const stdin = new QuietStdin();
      let handlers: TuiEventHandlers | undefined;
      const controller = {
        start(h: TuiEventHandlers) {
          handlers = h;
          h.onStatus({ statusLabel: "ready", busy: false });
        },
        submit() {},
        interrupt() {},
        resolveApproval() {},
        stop() {},
        mcpToolSelection: async (server: string) => ({
          ok: true,
          note: "",
          server,
          items: ["one", "two", "three", "four"].map((tool) => ({
            tool,
            grade: "read-only",
            checked: true,
          })),
        }),
      } as unknown as ChatTuiController;
      const status = {
        model: "sim-model",
        branch: "main",
        sandbox: true,
        turn: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        bgTasks: 0,
        busy: false,
        statusLabel: "ready",
      } as TuiStatus;
      mountTree(
        <ChatApp
          controller={controller}
          initialStatus={status}
          columns={columns}
          rows={rows}
          env={{}}
          keymapStore={{ load: () => ({}), save: () => {} }}
          detectReusableLogins={() => []}
        />,
        stdout,
        { stdin },
      );
      const shows = (text: string) =>
        vi.waitFor(async () => expect(await stdout.screen()).toContain(text));
      const list = async (): Promise<string[]> =>
        (await stdout.screen()).split("\n").filter((row) => /\[[x ]\] /u.test(row));
      await shows("type a task");
      stdin.type("/mcp tools demo");
      await shows("/mcp tools demo");
      stdin.type("\r");
      await shows("MCP tools · demo");
      if (busy) handlers?.onStatus({ busy: true, statusLabel: "thinking" });
      await new Promise((resolve) => setTimeout(resolve, MCP_TOOLS_CHECKLIST_TYPE_AHEAD_MS + 50));

      holdClock(performance.now()); // the two keys come within a quarter of a second
      stdin.type("\u001b[B");
      await vi.waitFor(async () => expect((await list())[1]).toContain("▸"));
      stdout.writeByAnotherProgram("GET /index.html 200\r\n");
      stdin.type("\u001b[B");
      await vi.waitFor(async () => expect((await list())[2]).toContain("▸"));
      const shown = await list();
      expect(shown.map((row) => /\] (\w+)/u.exec(row)?.[1])).toEqual([
        "one",
        "two",
        "three",
        "four",
      ]);
      expect(shown.filter((row) => row.includes("▸"))).toHaveLength(1);
    },
  );

  it("cuts a row the terminal draws wider than measured, and moves no other row", async () => {
    holdClock();
    const [columns, rows] = [40, 20];
    const stdout = new ScreenStdout(columns, rows);
    // Some terminals draw "ambiguous" characters, such as the ellipsis, in two cells.
    const wcwidth = (point: number): 0 | 1 | 2 => (point === 0x2026 ? 2 : 1);
    stdout.terminal.unicode.register({
      version: "ambiguous-wide",
      wcwidth,
      charProperties: (point) => wcwidth(point) << 1,
    });
    stdout.terminal.unicode.activeVersion = "ambiguous-wide";
    const instance = mount(stdout, true);
    const live = filled(columns, 8);
    for (let step = 0; step < 6; step += 1) {
      if (step === 2) live[3] = "wide ".padEnd(columns, "…");
      live[5] = `changed ${step}`;
      instance.rerender(<Chat settled={[]} live={[...live]} columns={columns} />);
    }
    await stdout.everything();
    const buffer = stdout.terminal.buffer.active;
    const shown = Array.from({ length: 8 }, (_, y) => buffer.getLine(y)?.translateToString(true));
    for (const y of [0, 1, 2, 4, 5, 6, 7]) expect(shown[y], `row ${y}`).toBe(live[y]);
    expect(shown[3]?.startsWith("wide …")).toBe(true);
  });

  it("leaves a stream that is not a terminal alone", () => {
    const file = { isTTY: false, write: () => true } as unknown as NodeJS.WriteStream;
    expect(changedRowsStdout(file)).toBe(file);
  });
});
