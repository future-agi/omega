/** A window that was narrower than 64 columns and is made wider: what the terminal has kept is not written into it a second time. */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink draws nothing when it believes that it runs in CI, and asks once whether the terminal is one that wraps its rows. */
const saved = vi.hoisted(() => {
  const names = [
    "TMUX",
    "VTE_VERSION",
    "KITTY_WINDOW_ID",
    "ALACRITTY_WINDOW_ID",
    "TERM_PROGRAM",
  ] as const;
  const before = Object.fromEntries(
    ["CI", "CONTINUOUS_INTEGRATION", ...names].map((name) => [name, process.env[name]]),
  );
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  for (const name of names) delete process.env[name];
  return before;
});
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { Terminal } from "@xterm/headless";
import { render as inkRender } from "ink";
import { ChatApp } from "./App.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

afterAll(() => {
  for (const [name, value] of Object.entries(saved))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

const ROWS = 30;
const MESSAGES = 50;
/** What the box and the rows around it cost, drawn a few times. All 50 messages are more than 6,000 signs. */
const FEW_BYTES = 4_000;
const REST = "The rest of this chat stands further up";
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
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class ResizableStdout extends EventEmitter {
  readonly isTTY = true;
  readonly rows = ROWS;
  written = "";
  constructor(
    public columns: number,
    private readonly terminal: Terminal,
  ) {
    super();
  }
  write = (chunk: string): boolean => {
    this.written += chunk;
    this.terminal.write(chunk);
    return true;
  };
  async resizeTo(columns: number): Promise<void> {
    this.columns = columns;
    this.terminal.resize(columns, ROWS);
    this.emit("resize");
    await pause(300);
  }
}
class SilentStdin extends EventEmitter {
  readonly isTTY = true;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): null {
    return null;
  }
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const word = (at: number): string => `reply-${String(at).padStart(3, "0")}`;
const said = (at: number): string =>
  `${word(at)} ${"some words that fill the row ".repeat(4).trim()}`;

/** `cuts`: a terminal that does not wrap its rows anew, and loses what has no room. */
async function chatOf(
  columns: number,
  {
    count = MESSAGES,
    cuts = false,
    textOf = said,
  }: {
    readonly count?: number;
    readonly cuts?: boolean;
    readonly textOf?: (at: number) => string;
  } = {},
) {
  const terminal = new Terminal({
    cols: columns,
    rows: ROWS,
    scrollback: 5_000,
    convertEol: true,
    allowProposedApi: true,
    ...(cuts ? { windowsPty: { backend: "conpty" as const, buildNumber: 19_000 } } : {}),
  });
  const stdout = new ResizableStdout(columns, terminal);
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start: (given) => {
      handlers = given;
    },
    submit() {},
    interrupt() {},
    resolveApproval() {},
    stop() {},
  };
  const app = inkRender(
    <ChatApp controller={controller} initialStatus={STATUS} onboarding={false} />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new SilentStdin() as unknown as NodeJS.ReadStream,
      stderr: stdout as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
    },
  );
  cleanups.push(() => {
    app.unmount();
    terminal.dispose();
  });
  /** All that the terminal holds, and what of it can be seen. */
  const all = (): string => {
    const { active } = terminal.buffer;
    return Array.from(
      { length: active.length },
      (_, row) => active.getLine(row)?.translateToString(true) ?? "",
    ).join("\n");
  };
  const screen = (): string => all().split("\n").slice(-ROWS).join("\n");
  const send = (at: number): void => {
    const text = textOf(at);
    handlers!.onMessage(
      at % 5 === 0
        ? { id: `a${at}`, role: "tool", text, tool: { name: "shell", state: "ok", detail: text } }
        : { id: `a${at}`, role: at % 2 === 0 ? "user" : "assistant", text },
    );
  };
  const say = async (at: number): Promise<void> => {
    send(at);
    await vi.waitFor(() => expect(all()).toContain(word(at)), { timeout: 5_000 });
  };
  await vi.waitFor(() => expect(screen()).toContain("What should we do?"), { timeout: 5_000 });
  for (let at = 1; at < count; at += 1) send(at);
  await say(count);
  await pause(100);
  /** How often each message was written since `from`. */
  const timesWritten = (from: number): number[] =>
    Array.from(
      { length: count },
      (_, at) => stdout.written.slice(from).split(word(at + 1)).length - 1,
    );
  return { stdout, all, screen, say, timesWritten };
}

describe("a window that is made wider again, from under 64 columns", () => {
  it("writes no message a second time that was printed in the narrow window", async () => {
    const chat = await chatOf(50);
    const before = chat.stdout.written.length;
    await chat.stdout.resizeTo(120);
    expect(chat.timesWritten(before).filter((times) => times > 0)).toEqual([]);
    expect(chat.stdout.written.length - before).toBeLessThan(FEW_BYTES);
    for (let at = 1; at <= MESSAGES; at += 1)
      expect(chat.all().split(word(at)), word(at)).toHaveLength(2);
    expect(chat.screen().match(/What should we do\?/gu)).toHaveLength(1);
    expect(chat.stdout.written).not.toContain("\u001b[3J");
    // The chat goes on in the new width, below what stands there.
    await chat.say(51);
    expect(chat.all().split(word(51))).toHaveLength(2);
    expect(chat.all().indexOf(word(50))).toBeLessThan(chat.all().indexOf(word(51)));
  }, 30_000);

  it("draws only the end anew where the window has cut rows off, and says where the rest is", async () => {
    const chat = await chatOf(100, { cuts: true });
    await chat.stdout.resizeTo(50);
    const before = chat.stdout.written.length;
    await chat.stdout.resizeTo(120);
    const times = chat.timesWritten(before);
    const again = times.filter((count) => count > 0);
    expect(again.length).toBeGreaterThan(2);
    expect(again.length).toBeLessThanOrEqual(ROWS);
    // They are the last ones, each once.
    expect(times.slice(-again.length)).toEqual(again.map(() => 1));
    expect(chat.stdout.written.length - before).toBeLessThan(3 * FEW_BYTES);
    // The line stands right above them.
    const first = MESSAGES - again.length + 1;
    expect(chat.all()).toMatch(
      new RegExp(`${REST}[^\\n]*\\n(?:(?!reply-).*\\n)*.*${word(first)}`, "u"),
    );
    expect(chat.screen()).toContain(word(MESSAGES));
    expect(chat.screen().match(/What should we do\?/gu)).toHaveLength(1);
    expect(chat.stdout.written).not.toContain("\u001b[3J");

    // What comes next is written once, and nothing before it again.
    const then = chat.stdout.written.length;
    for (const at of [51, 52]) await chat.say(at);
    expect(chat.timesWritten(then).filter((count) => count > 0)).toEqual([]);
    for (const at of [51, 52]) expect(chat.all().split(word(at))).toHaveLength(2);
    expect(chat.all().split(REST)).toHaveLength(2);

    // Wider still, nothing is lost and nothing is drawn anew.
    const later = chat.stdout.written.length;
    await chat.stdout.resizeTo(140);
    expect(chat.timesWritten(later).filter((count) => count > 0)).toEqual([]);
  }, 30_000);

  it("draws a chat that has room in the window as a whole, with its header", async () => {
    const chat = await chatOf(100, { count: 2 });
    await chat.stdout.resizeTo(50);
    await chat.stdout.resizeTo(120);
    expect(chat.screen()).toMatch(/^ *Omega in \S/mu);
    for (const at of [1, 2]) expect(chat.screen().split(word(at))).toHaveLength(2);
    expect(chat.all()).not.toContain(REST);
  }, 30_000);

  it.each([
    ["short", (at: number) => word(at)],
    [
      "long",
      (at: number) =>
        `${word(at)} ${"some words that fill the row ".repeat(at % 7 === 0 ? 30 : 6)}`,
    ],
    [
      "Markdown",
      (at: number) =>
        `**${word(at)}**\n\n- [a name](https://example.com/${"long/".repeat(30)})\n- \`code\``,
    ],
    ["of all kinds", (at: number) => (at % 3 === 0 ? said(at) : word(at))],
  ] as const)(
    "loses no message on the way: %s",
    async (_what, textOf) => {
      for (const widths of [
        [50, 120],
        [50, 70],
        [60, 50, 64],
      ] as const) {
        for (const cuts of [true, false]) {
          const chat = await chatOf(100, { cuts, textOf });
          for (const width of widths) await chat.stdout.resizeTo(width);
          const all = chat.all();
          const lost = Array.from({ length: MESSAGES }, (_, at) => word(at + 1)).filter(
            (one) => !all.includes(one),
          );
          expect(lost, `${widths.join(" ")} ${cuts}`).toEqual([]);
          expect(chat.screen()).toContain(word(MESSAGES));
        }
      }
    },
    60_000,
  );
});
