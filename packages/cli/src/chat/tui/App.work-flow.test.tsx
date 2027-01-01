/** The work above an answer in the running chat: from the reports of the mouse and the bytes of the keys to what stands on the screen. */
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
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { Terminal } from "@xterm/headless";
import { render as inkRender } from "ink";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import { ChatApp } from "./App.js";
import { recordedTeam } from "./team-recorded.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});

class TerminalStdout extends EventEmitter {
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
const [F4, UP, DOWN, ENTER, ESC, TAB] = ["\u001bOS", "\u001b[A", "\u001b[B", "\r", "\u001b", "\t"];
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const cleanups: (() => void)[] = [];
let shop = "";
beforeEach(() => {
  shop = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-app-work-")));
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  rmSync(shop, { recursive: true, force: true });
});

async function openChat({ columns = 120, rows = 40, fullscreen = true } = {}) {
  const terminal = new Terminal({
    cols: columns,
    rows,
    scrollback: 1000,
    allowProposedApi: true,
    convertEol: true,
  });
  if (fullscreen) terminal.write("\u001B[?1049h\u001B[H");
  const stdout = new TerminalStdout(columns, rows, terminal);
  const stdin = new KeyStdin();
  const sent: string[] = [];
  const interrupts = vi.fn();
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(given) {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit(text) {
      sent.push(text);
    },
    interrupt: interrupts,
    resolveApproval() {},
  };
  const instance = inkRender(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      fullscreen={fullscreen}
      workspaceRoot={shop}
      env={{ HOME: shop, OMEGA_HOME: path.join(shop, ".omega"), PATH: "/usr/bin:/bin" }}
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
    const buffer = terminal.buffer.active;
    const from = fullscreen ? buffer.baseY : 0;
    return Array.from(
      { length: fullscreen ? rows : buffer.length },
      (_, y) => buffer.getLine(from + y)?.translateToString(true) ?? "",
    );
  };
  const seen = (text: string | RegExp): Promise<void> =>
    vi.waitFor(
      () =>
        expect(screen().join("\n")).toMatch(
          text instanceof RegExp
            ? text
            : new RegExp(text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
        ),
      { timeout: 8_000 },
    );
  const rowOf = (text: string): number => screen().findIndex((line) => line.includes(text));
  const place = (text: string): { readonly col: number; readonly row: number } => {
    const row = rowOf(text);
    expect(row, `${text}\n${screen().join("\n")}`).toBeGreaterThanOrEqual(0);
    return { row: row + 1, col: screen()[row]!.indexOf(text) + 2 };
  };
  const type = async (...events: string[]): Promise<void> => {
    for (const event of events) {
      stdin.type(event);
      await pause(25);
    }
    await pause(90);
  };
  const click = async (text: string): Promise<void> => {
    const { col, row } = place(text);
    await type(`\u001B[<0;${col};${row}M`, `\u001B[<0;${col};${row}m`);
  };
  const point = async (text: string): Promise<void> => {
    const { col, row } = place(text);
    await type(`\u001B[<35;${col};${row}M`);
  };
  await seen("Ask anything");
  return { screen, seen, rowOf, type, click, point, sent, interrupts, h: handlers! };
}
type Chat = Awaited<ReturnType<typeof openChat>>;

const ANSWER = "The cart waited for each price.\n\nNow it asks for all of them at once.";
function begin({ h }: Chat): void {
  h.onMessage({ id: "u-1", role: "user", text: "why is the cart slow?" });
  h.onStatus({ busy: true, statusLabel: "thinking" });
  for (const file of ["src/cart.ts", "src/tax.ts"]) {
    h.onTool({ id: `r-${file}`, name: "file_read", state: "running", detail: file });
    h.onTool({
      id: `r-${file}`,
      name: "file_read",
      state: "ok",
      detail: file,
      output: `the text of ${file}`,
    });
  }
  h.onTool({ id: "c1", name: "shell", state: "running", detail: "npm test" });
  h.onTool({
    id: "c1",
    name: "shell",
    state: "ok",
    detail: "npm test",
    output: "✓ prices every item\nTests  3 passed (3)",
    summary: "exit 0",
  });
}
function end({ h }: Chat): void {
  h.onMessage({ id: "a-final-1", role: "assistant", text: ANSWER });
  h.onStatus({ busy: false, statusLabel: "ready" });
}

describe("the work above an answer", () => {
  it("stands between the question and the answer, and nothing of it stands below", async () => {
    const chat = await openChat();
    begin(chat);
    end(chat);
    await chat.seen(/▸ Worked/u);
    await chat.seen("Now it asks for all of them at once.");
    const [question, work, answer, box] = [
      "why is the cart slow?",
      "▸ Worked",
      "The cart waited",
      "Ask anything",
    ].map(chat.rowOf) as [number, number, number, number];
    expect(question).toBeLessThan(work);
    expect(work).toBeLessThan(answer);
    expect(chat.screen()[work]).toMatch(/2 reads · 1 command · (?:3 )?tests pass/u);
    expect(chat.screen()[answer]).toMatch(/✦ The cart waited/u);
    expect(chat.screen().slice(answer, box).join("\n")).not.toMatch(
      /Worked|Read 2 files|ran 1 command|Ran/iu,
    );
  });

  it("is there from the first step on, in the row in which it stays when the answer comes", async () => {
    const chat = await openChat();
    begin(chat);
    await chat.seen(/▸ Working/u);
    const row = chat.rowOf("▸ Working");
    expect(row).toBeGreaterThan(chat.rowOf("why is the cart slow?"));
    end(chat);
    await chat.seen(/▸ Worked/u);
    expect(chat.rowOf("▸ Worked")).toBe(row);
    expect(chat.screen().join("\n")).not.toContain("Working");
  });

  it("opens and closes with clicks, level by level, and the clicked row never moves", async () => {
    const chat = await openChat();
    begin(chat);
    end(chat);
    await chat.seen(/▸ Worked/u);
    await pause(150);
    const closed = chat.screen();
    const row = chat.rowOf("▸ Worked");
    await chat.click("Worked");
    await chat.seen("▾ Worked");
    expect(chat.rowOf("▾ Worked")).toBe(row);
    expect(chat.rowOf("▸ Read 2 files")).toBe(row + 1);
    expect(chat.rowOf("▸ Ran npm test")).toBe(row + 2);
    expect(chat.rowOf("The cart waited")).toBeGreaterThan(row + 2);
    const command = chat.rowOf("▸ Ran npm test");
    await chat.click("Ran npm test");
    await chat.seen("$ npm test");
    expect(chat.rowOf("▾ Ran npm test")).toBe(command);
    expect(chat.rowOf("✓ prices every item")).toBe(command + 2);
    await chat.click("Ran npm test");
    expect(chat.rowOf("$ npm test")).toBe(-1);
    // Two fast clicks are two clicks, and mark no word.
    await chat.click("Worked");
    await vi.waitFor(() => expect(chat.screen()).toEqual(closed));
  });

  it("lights up under the pointer, and is quiet again when that has gone", async () => {
    const chat = await openChat();
    begin(chat);
    end(chat);
    await chat.seen(/▸ Worked/u);
    const quiet = chat.screen();
    await chat.point("Worked");
    await chat.seen(/▸ Worked[^\n]*click to open/u);
    expect(chat.rowOf("The cart waited")).toBe(
      quiet.findIndex((line) => line.includes("The cart waited")),
    );
    await chat.point("The cart waited");
    await vi.waitFor(() => expect(chat.screen()).toEqual(quiet));
    expect(chat.sent).toEqual([]);
  });

  it("Ctrl+N toggles the newest work card without opening the all-steps overlay", async () => {
    const chat = await openChat();
    begin(chat);
    end(chat);
    await chat.seen("▸ Worked");
    await chat.type("\u000e");
    await chat.seen("▾ Worked");
    await chat.type("\u000e");
    await chat.seen("▸ Worked");
  });

  it("goes with the keys alone: F4, Down, Enter, and Esc leads back to the message", async () => {
    const chat = await openChat();
    begin(chat);
    end(chat);
    await chat.seen(/▸ Worked/u);
    await chat.type(F4);
    await chat.seen("Enter · Esc back");
    await chat.type(ENTER);
    await chat.seen("▾ Worked");
    await chat.type(DOWN, TAB, "e");
    await chat.seen("$ npm test");
    await chat.type(" ");
    await vi.waitFor(() => expect(chat.rowOf("$ npm test")).toBe(-1));
    await chat.type(UP, UP, ENTER);
    await chat.seen("▸ Worked");
    await chat.type(ESC);
    await vi.waitFor(() => expect(chat.rowOf("Esc back")).toBe(-1));
    // None of these keys was written, sent or taken for a stop.
    expect(chat.sent).toEqual([]);
    expect(chat.interrupts).not.toHaveBeenCalled();
    await chat.type("e", "h");
    await chat.seen(/❯ eh/u);
  });

  it("gives what is typed to the message, also while a row is marked, and Esc still stops the work", async () => {
    const chat = await openChat();
    begin(chat);
    await chat.seen(/▸ Working/u);
    await chat.type(F4);
    await chat.seen("Enter · Esc back");
    await chat.type(ESC);
    expect(chat.interrupts).not.toHaveBeenCalled();
    await chat.type(F4, "w");
    await chat.seen(/❯ w/u);
    expect(chat.rowOf("Esc back")).toBe(-1);
  });

  it("draws the steps once: in the open card, or in the rows above the live one", async () => {
    const chat = await openChat();
    begin(chat);
    chat.h.onTool({ id: "c2", name: "shell", state: "running", detail: "npm run build" });
    await chat.seen(/▸ Working/u);
    await chat.click("Working");
    await chat.seen("▾ Working");
    await vi.waitFor(() =>
      expect(chat.screen().filter((line) => /Ran +npm test/u.test(line))).toHaveLength(1),
    );
    expect(chat.screen().join("\n")).toMatch(/● Running npm run build/u);
    // What happens now is still said at the bottom.
    expect(chat.screen().join("\n")).toMatch(/✦ Running npm run build/u);
  });

  it("lists the agents while they work, opens one in place, and leads to its page on the board", async () => {
    const chat = await openChat({ rows: 50 });
    begin(chat);
    for (const one of recordedTeam("team5").steps)
      if (one.ms < 30_000)
        one.play({
          onSocietyBoardEvent: (event) =>
            chat.h.onSocietyBoardEvent?.({
              ...event,
              timestamp: new Date().toISOString(),
            } as SocietyBoardEvent),
          onTeamWatch: () => {},
        });
    await chat.seen(/▸ Working[^\n]*2 agents running/u);
    await chat.click("Working");
    await chat.seen(/▾ Agents · 2 working · 1 failed · 2 done/u);
    const first = chat.screen()[chat.rowOf("▾ Agents") + 1]!;
    const name = /● (\S+(?: \S+)*)/u.exec(first)![1]!;
    await chat.click(`● ${name}`);
    await chat.seen(/Task +\S/u);
    expect(chat.rowOf(`▾ ● ${name}`)).toBe(chat.rowOf("▾ Agents") + 1);
    await chat.click("Open the whole thread");
    await vi.waitFor(() => expect(chat.rowOf("Open the whole thread")).toBe(-1));
    expect(chat.screen().join("\n")).toContain(name);
  });

  it("says one number of agents above the answer and in the bottom row, in every frame", async () => {
    const chat = await openChat({ rows: 50 });
    begin(chat);
    let sequence = 0;
    const tell = (kind: string, id: string, more: object): void =>
      chat.h.onSocietyBoardEvent?.({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence: (sequence += 1),
        timestamp: new Date().toISOString(),
        kind,
        nodeId: "n1",
        metadata: { memberId: `agent-${id}-explore`, subtaskId: id, ...more },
      } as unknown as SocietyBoardEvent);
    const names = ["one", "two", "three", "four", "five", "six"].map((id) => ({
      id,
      name: `Read ${id}.md`,
    }));
    const pairs = new Set<string>();
    const watch = setInterval(() => {
      const all = chat.screen().join("\n");
      const [above, below] = [/(\d+) agents? running/u, /(\d+) agents? working/u].map(
        (of) => of.exec(all)?.[1],
      );
      if (above !== undefined && below !== undefined) pairs.add(`${above} above, ${below} below`);
    }, 10);
    chat.h.onTeamWatch?.({ kind: "tasks", at: Date.now(), runId: "r", tasks: 6, names });
    for (const { id, name } of names.slice(0, 2))
      tell("agent.task.delegated", id, { objective: name });
    // Two work and four wait for their turn: six was the wrong number.
    await chat.seen(/2 agents running/u);
    await chat.seen(/2 agents working/u);
    for (const { id, name } of names.slice(2, 5))
      tell("agent.task.delegated", id, { objective: name });
    await chat.seen(/5 agents running/u);
    tell("agent.task.completed", "one", { ok: true, summary: "Fine." });
    await chat.seen(/4 agents running/u);
    await pause(200);
    clearInterval(watch);
    expect([...pairs]).toEqual(["2 above, 2 below", "5 above, 5 below", "4 above, 4 below"]);
  }, 20_000);

  it("is printed above the answer, too, in a chat that the terminal scrolls", async () => {
    const chat = await openChat({ fullscreen: false });
    begin(chat);
    end(chat);
    await chat.seen("Now it asks for all of them at once.");
    const all = chat.screen();
    const work = all.findIndex((line) => /^ *Tests pass/u.test(line));
    expect(work).toBeGreaterThan(0);
    expect(work).toBeLessThan(all.findIndex((line) => line.includes("The cart waited")));
    expect(all.join("\n")).not.toContain("▸ Worked");
  });
});
