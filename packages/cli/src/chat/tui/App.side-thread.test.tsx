/** `/btw` in the running chat: a panel beside it that has the keys alone, and `/side`, which is no question. */
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Ink draws nothing when it believes that it runs in CI, which it asks once, when it is loaded. */
const saved = vi.hoisted(() => {
  const before = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return before;
});

import { Terminal } from "@xterm/headless";
import { render } from "ink";
import { ChatApp } from "./App.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import { sideThreadDock } from "./use-side-thread.js";

afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

class Screen extends EventEmitter {
  readonly isTTY = true;
  constructor(
    readonly columns: number,
    readonly rows: number,
    private readonly terminal: Terminal,
  ) {
    super();
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    return true;
  };
}
class Keys extends EventEmitter {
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
const [ENTER, ESC] = ["\r", "\u001b"];
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const cleanups: (() => void)[] = [];
let home = "";
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-side-thread-")));
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  rmSync(home, { recursive: true, force: true });
});

async function openChat({ columns = 140, rows = 42, canAsk = true } = {}) {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, convertEol: true });
  terminal.write("\u001B[?1049h\u001B[H");
  const [stdout, stdin] = [new Screen(columns, rows, terminal), new Keys()];
  const [sent, dispatched]: [string[], string[]] = [[], []];
  const asked: { question: string; thread: readonly { question: string; answer: string }[] }[] = [];
  const answers: ((answer: string | Error) => void)[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(given) {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit: (text) => void sent.push(text),
    interrupt() {},
    resolveApproval() {},
    dispatchSlash: (line) => void dispatched.push(line),
    ...(canAsk
      ? {
          askBeside: (question, { thread }) => {
            asked.push({ question, thread });
            return new Promise<string>((resolve, reject) => {
              answers.push((answer) =>
                answer instanceof Error ? reject(answer) : resolve(answer),
              );
            });
          },
        }
      : {}),
  };
  const instance = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      fullscreen
      workspaceRoot={home}
      env={{ HOME: home, OMEGA_HOME: path.join(home, ".omega"), PATH: "/usr/bin:/bin" }}
      copyToClipboard={() => "clipboard"}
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
    terminal.dispose();
  });
  const screen = (): string[] => {
    const { active } = terminal.buffer;
    return Array.from(
      { length: rows },
      (_, y) => active.getLine(active.baseY + y)?.translateToString(true) ?? "",
    );
  };
  const dock = sideThreadDock(columns);
  /** The two halves of the window, each as its rows. */
  const chat = (): string[] => screen().map((row) => row.slice(0, columns - dock).trimEnd());
  const panel = (): string[] => screen().map((row) => row.slice(columns - dock));
  const seen = (text: string | RegExp): Promise<void> =>
    vi.waitFor(
      () => {
        const all = screen().join("\n");
        if (typeof text === "string") expect(all).toContain(text);
        else expect(all).toMatch(text);
      },
      { timeout: 8_000 },
    );
  const type = async (...keys: string[]): Promise<void> => {
    for (const key of keys) {
      stdin.type(key);
      await pause(20);
    }
    await pause(80);
  };
  await seen("Ask anything");
  const h = handlers!;
  h.onMessage({ id: "u-1", role: "user", text: "why is the cart slow?" });
  h.onMessage({ id: "a-1", role: "assistant", text: "It waits for each price." });
  await seen("It waits for each price.");
  return { screen, chat, panel, seen, type, sent, dispatched, asked, answers, h };
}
type Chat = Awaited<ReturnType<typeof openChat>>;
const ask = async (chat: Chat, line: string): Promise<void> => {
  await chat.type(...line);
  await chat.type(ENTER);
};
/** The last `❯` of a half: the box where one writes. That of the chat has no words while it rests. */
const boxAt = (rows: readonly string[]): number =>
  rows.reduce((last, row, at) => (/^[│ ]*❯/u.test(row) ? at : last), -1);

describe("/btw beside the chat", { timeout: 30_000 }, () => {
  it("asks the real side question, and its panel stands at the right at full height while the chat keeps its own", async () => {
    const chat = await openChat();
    const box = boxAt(chat.screen());
    await ask(chat, "/btw what is a monad?");
    await chat.seen("Answering");
    expect(chat.asked).toEqual([{ question: "what is a monad?", thread: [] }]);
    chat.answers[0]!("A value in a **context**.");
    await chat.seen("✦ A value in a context.");

    // One hairline from the first row of the window to the last, and nothing of the panel left of it.
    for (const row of chat.panel()) expect(row.startsWith("│"), row).toBe(true);
    expect(chat.panel().join("\n")).toContain("❯ what is a monad?");
    expect(chat.chat().join("\n")).not.toMatch(/monad|btw/u);
    // The chat is all there, its message box at the height where it was, and that of the panel beside it.
    expect(chat.chat().join("\n")).toContain("why is the cart slow?");
    expect(chat.chat().join("\n")).toContain("✦ It waits for each price.");
    expect(boxAt(chat.chat())).toBe(box);
    expect(boxAt(chat.panel())).toBe(box);
    expect(chat.screen().join("\n")).not.toMatch(/\bYou\b|[┌┐└┘]|Side note recorded/u);
    expect([chat.sent, chat.dispatched]).toEqual([[], []]);
  });

  it("has the keys alone: no letter and no Enter of a follow-up reaches the chat", async () => {
    const chat = await openChat();
    await ask(chat, "/btw what is a monad?");
    chat.answers[0]!("A value in a context.");
    await chat.seen("A value in a context.");
    await chat.type(..."can you say it shorter?");
    expect(chat.panel().join("\n")).toContain("❯ can you say it shorter?");
    expect(chat.chat().join("\n")).not.toContain("shorter");
    await chat.type(ENTER);
    expect(chat.asked.at(-1)).toEqual({
      question: "can you say it shorter?",
      thread: [{ question: "what is a monad?", answer: "A value in a context." }],
    });
    // Keys that do something in the message box do nothing in the chat either.
    await chat.type("\u0013", "\u001b[A", "\t", "/", ESC);
    await chat.seen("Ask anything");
    expect(chat.sent).toEqual([]);
    expect(chat.dispatched).toEqual([]);
    expect(chat.screen().join("\n")).not.toMatch(/shorter|monad|│/u);

    // Esc gave the keys back: the next message goes to the chat, and only that.
    await chat.type(..."and the tax?", ENTER);
    expect(chat.sent).toEqual(["and the tax?"]);
    expect(chat.asked).toHaveLength(2);
  });

  it("goes on while the panel is closed, says so in the bottom row, and opens again with /btw", async () => {
    const chat = await openChat();
    await ask(chat, "/btw what is a monad?");
    await chat.type(..."half a", ESC);
    await chat.seen("btw · answering…");
    chat.answers[0]!("A value in a context.");
    await chat.seen("btw · 1 unread");
    await ask(chat, "/btw");
    await chat.seen("✦ A value in a context.");
    expect(chat.asked).toHaveLength(1);
    expect(chat.panel().join("\n")).toContain("❯ half a");
    expect(chat.screen().join("\n")).not.toContain("unread");
  });

  it("says why there is no answer", async () => {
    const chat = await openChat();
    await ask(chat, "/btw why?");
    chat.answers[0]!(new Error("no key for this model"));
    await chat.seen("✦ No answer: no key for this model");
  });

  it("gives the keys to a permission that Omega asks for, and takes them again after it", async () => {
    const chat = await openChat();
    await ask(chat, "/btw what is a monad?");
    chat.answers[0]!("A value in a context.");
    await chat.seen("A value in a context.");
    chat.h.onApproval({
      id: "run-1",
      command: "npm run migrate",
      risk: "high",
      allowedDecisions: ["deny", "once"],
      workspaceContained: true,
      fromLocalGate: true,
    });
    await vi.waitFor(() => expect(chat.chat().join("\n")).toContain("npm run migrate"));
    expect(chat.panel().join("\n")).toContain("A value in a context.");
    await chat.type("z");
    expect(chat.panel().join("\n")).not.toContain("❯ z");
    chat.h.onApprovalResolved?.("run-1");
    await vi.waitFor(() => expect(chat.chat().join("\n")).not.toContain("npm run migrate"));
    await chat.type(..."so?");
    expect(chat.panel().join("\n")).toMatch(/❯ (?:z)?so\?/u);
  });

  it("reads with the wheel where the pointer is: in the panel, or in the chat", async () => {
    const chat = await openChat();
    const long = (word: string): string =>
      Array.from({ length: 70 }, (_, at) => `- ${word} ${at + 1}.`).join("\n");
    chat.h.onMessage({ id: "a-2", role: "assistant", text: long("chat line") });
    await chat.seen("chat line 70.");
    await ask(chat, "/btw all of it?");
    chat.answers[0]!(long("side line"));
    await chat.seen("side line 5.");
    expect(chat.panel().join("\n")).not.toContain("side line 70.");
    const [before, wheel] = [chat.chat(), "\u001b[<65;120;10M"];
    await chat.type(...Array.from({ length: 40 }, () => wheel));
    expect(chat.panel().join("\n")).toContain("side line 70.");
    expect(chat.chat()).toEqual(before);
    const panel = chat.panel();
    await chat.type(...Array.from({ length: 5 }, () => "\u001b[<64;20;10M"));
    expect(chat.chat().join("\n")).not.toContain("chat line 70.");
    expect(chat.panel()).toEqual(panel);
  });

  it("takes the place of the message box where the window is narrow, and leaves the end of the chat above it", async () => {
    const chat = await openChat({ columns: 80, rows: 24 });
    await ask(chat, "/btw what is a monad?");
    chat.answers[0]!("A value in a context.");
    await chat.seen("✦ A value in a context.");
    expect(chat.screen().join("\n")).not.toContain("│");
    expect(chat.screen().join("\n")).toContain("It waits for each price.");
    expect(chat.screen().join("\n")).not.toContain("Ask anything");
    await chat.type(..."more", ENTER);
    expect([chat.sent, chat.asked.length]).toEqual([[], 2]);
    await chat.type(ESC);
    await chat.seen("Ask anything");
  });
});

describe("what is no question beside the chat", { timeout: 30_000 }, () => {
  it("/side <note> goes to the chat as an instruction and opens nothing", async () => {
    const chat = await openChat();
    await ask(chat, "/side always answer in French");
    await vi.waitFor(() => expect(chat.dispatched).toEqual(["/side always answer in French"]));
    expect(chat.asked).toEqual([]);
    expect(chat.screen().join("\n")).not.toMatch(/│|tools off/u);
  });

  it("/btw answers in the chat where the controller has no panel for it, and with --json", async () => {
    const without = await openChat({ canAsk: false });
    await ask(without, "/btw what is a monad?");
    await vi.waitFor(() => expect(without.dispatched).toEqual(["/btw what is a monad?"]));
    const receipt = await openChat();
    await ask(receipt, "/btw what is a monad? --json");
    await vi.waitFor(() => expect(receipt.dispatched).toEqual(["/btw what is a monad? --json"]));
    expect(receipt.asked).toEqual([]);
  });
});
