/**
 * The rows of the agents below the message box, in the whole chat on a terminal of its own screen: real events of agents go in, the
 * picture of the terminal is read, and keys and clicks go the way they come from a person.
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink draws nothing when it believes that it runs in CI; that is read once, when it is loaded. */
const savedCiEnv = vi.hoisted(() => {
  const saved = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
    FORCE_COLOR: process.env.FORCE_COLOR,
  };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  process.env.FORCE_COLOR = "3";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { render as inkRender } from "ink";
import { ChatApp } from "./App.js";
import { messageBoxAt, messageBoxText } from "./message-box.test-helper.js";
import { sideRoom } from "./right-side.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

// The rows wait three seconds after a key, and a machine can be busy.
vi.setConfig({ testTimeout: 40_000 });
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

class ScreenOut extends EventEmitter {
  readonly isTTY = true;
  constructor(
    readonly columns: number,
    readonly rows: number,
    private readonly terminal: Terminal,
  ) {
    super();
  }
  onScreen: (() => void) | undefined;
  write = (chunk: string): boolean => {
    this.terminal.write(chunk, () => this.onScreen?.());
    return true;
  };
}

class Keys extends EventEmitter {
  readonly isTTY = true;
  #pending: string | null = null;
  setRawMode(): void {}
  setEncoding(): void {}
  ref(): void {}
  unref(): void {}
  resume(): void {}
  pause(): void {}
  read(): string | null {
    const chunk = this.#pending;
    this.#pending = null;
    return chunk;
  }
  type(chunk: string): void {
    this.#pending = chunk;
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
const [ESC, UP, DOWN, ENTER] = ["\u001b", "\u001b[A", "\u001b[B", "\r"] as const;
const lastAt = (rows: readonly string[], is: (row: string) => boolean): number =>
  rows.map(is).lastIndexOf(true);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** After the message was sent the rows wait until the hand rests. */
const ROWS_COME = { timeout: 9_000, interval: 50 };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Opened {
  readonly columns?: number;
  readonly rows?: number;
  readonly verbose?: boolean;
  /** What else the controller of the chat has. */
  readonly more?: object;
}

async function open({ columns = 120, rows = 34, verbose = true, more = {} }: Opened = {}) {
  const terminal = new Terminal({
    cols: columns,
    rows,
    scrollback: 100,
    allowProposedApi: true,
    convertEol: true,
  });
  terminal.write("\u001b[?1049h\u001b[H");
  const stdout = new ScreenOut(columns, rows, terminal);
  const stdin = new Keys();
  const submitted: string[] = [];
  const decisions: string[] = [];
  const interrupt = vi.fn();
  let handlers!: TuiEventHandlers;
  const processes: object[] = [];
  const controller = {
    start(h: TuiEventHandlers) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false, mode: "default" });
    },
    stop() {},
    submit(text: string) {
      submitted.push(text);
      handlers.onStatus({ busy: true, statusLabel: "working" });
    },
    interrupt,
    resolveApproval(id: string, decision: string) {
      decisions.push(`${id} ${decision}`);
    },
    listProcesses: () => processes,
    ...more,
  } as unknown as ChatTuiController;
  const instance = inkRender(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      fullscreen
      env={{}}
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
    return Array.from(
      { length: rows },
      (_, at) =>
        buffer
          .getLine(buffer.baseY + at)
          ?.translateToString(true)
          .replace(/\u2590$/u, "")
          .trimEnd() ?? "",
    );
  };
  const frame = (): string => screen().join("\n");
  const key = async (chunk: string, wait = 40): Promise<void> => {
    stdin.type(chunk);
    await pause(wait);
  };
  const say = async (words: string): Promise<void> => {
    for (const letter of words) await key(letter, 3);
    await key(ENTER);
  };
  let sequence = 0;
  const event = (runId: string, kind: string, memberId: string, data: object): void =>
    handlers.onSocietyBoardEvent?.({
      protocol: "omega-society-tree-event/v0",
      runId,
      sequence: sequence++,
      timestamp: new Date().toISOString(),
      kind,
      nodeId: "root",
      metadata: { memberId, subtaskId: memberId, ...data },
    } as never);
  const swarm = (runId: string, names: readonly string[]): void => {
    names.forEach((name, at) =>
      event(runId, "agent.task.delegated", `candidate-${at}-${name}`, {
        objective: `Look at the ${name}`,
      }),
    );
  };
  const done = (runId: string, at: number, name: string): void =>
    event(runId, "agent.task.completed", `candidate-${at}-${name}`, {
      ok: true,
      summary: `The ${name} is fine.`,
    });
  const lane = (id: string, task: string): void => {
    handlers.onTeamWatch?.({
      kind: "lane",
      at: Date.now(),
      role: "Researcher",
      by: "omega",
      id,
      task,
    });
    handlers.onTeamWatch?.({ kind: "lane-turn", at: Date.now(), id });
  };
  const answer = (text = "Two things are missing."): void => {
    handlers.onMessage({ id: `a-final-${(sequence += 1)}`, role: "assistant", text });
    handlers.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
  };
  const ask = (id: string): void =>
    handlers.onApproval({
      id,
      command: "npm run probe",
      risk: "high",
      origin: "foreground",
    } as Parameters<TuiEventHandlers["onApproval"]>[0]);
  const click = async (words: string | number): Promise<void> => {
    const row =
      typeof words === "number" ? words : lastAt(screen(), (line) => line.includes(words));
    await key(`\u001b[<0;30;${row + 1}M`, 10);
    await key(`\u001b[<0;30;${row + 1}m`, 150);
  };
  /** The rows between the message box and the bottom rows. */
  const below = (): string[] => {
    const all = screen();
    const box = lastAt(all, (line) => /^ *─{20,} *$/u.test(line));
    return all.slice(
      box + 1,
      lastAt(all, (line) => /asks first/u.test(line)),
    );
  };
  /** The row of an agent that the keys are on. */
  const markedRow = (): string | undefined => below().find((line) => /^ *❯ +\S/u.test(line));
  await vi.waitFor(() => expect(frame()).toContain("Ask anything"));
  if (verbose) {
    await say("/verbose on");
    await pause(100);
  }
  /** The person's message begins two swarms, an agent in the background and a command. */
  const work = async (): Promise<void> => {
    await say("look at the shop");
    await vi.waitFor(() => expect(submitted).toContain("look at the shop"));
    swarm("run-1", ["cart", "mail", "tax", "login", "search"]);
    swarm("run-2", ["german", "french", "polish"]);
    lane("bg-1", "Read the docs");
    done("run-1", 1, "mail");
  };
  const rightSide = (): string[] => {
    const room = sideRoom(columns, rows);
    if (room === undefined) return [];
    const buffer = terminal.buffer.active;
    return Array.from(
      { length: rows },
      (_, at) =>
        buffer
          .getLine(buffer.baseY + at)
          ?.translateToString(true, room.from, room.from + room.columns)
          .trimEnd() ?? "",
    );
  };
  const rowsAreThere = (): Promise<void> =>
    vi.waitFor(() => {
      if (sideRoom(columns, rows) !== undefined) {
        const panel = rightSide().join("\n");
        expect(panel).toMatch(/\d+ swarms?|\d+ agents? working/u);
        return;
      }
      expect(below().join("\n")).toMatch(/swarm of|working/u);
    }, ROWS_COME);
  return {
    screen,
    frame,
    key,
    say,
    swarm,
    done,
    lane,
    answer,
    ask,
    click,
    below,
    markedRow,
    work,
    rowsAreThere,
    submitted,
    decisions,
    interrupt,
    processes,
    stdout,
    handlers: () => handlers,
  };
}

describe("the rows of the agents below the message box", () => {
  it("leave the steps of an agent to its page, with verbose on too; Omega's own steps stand in the chat", async () => {
    const { work, rowsAreThere, handlers, frame } = await open();
    await work();
    await rowsAreThere();
    const step = (id: string, name: string, detail: string): void => {
      handlers().onTool({ id, name, state: "running", detail });
      handlers().onTool({ id, name, state: "ok", detail, output: `what ${detail} holds` });
    };
    step("m1", "society:file_read", "src/of-an-agent.js");
    step("t1", "file_read", "src/own.js");
    await vi.waitFor(() => expect(frame()).toContain("src/own.js"));
    expect(frame()).not.toMatch(/of-an-agent|Team read/u);
  });
  it("name every job with verbose on, and all numbers of the picture are the same", async () => {
    const { work, rowsAreThere, below, frame, screen } = await open();
    await work();
    await rowsAreThere();
    const rows = below().join("\n");
    expect(rows.match(/swarm of \d/gu)).toEqual(["swarm of 5", "swarm of 3"]);
    expect(rows).toMatch(/^ +(?:✦ +)?\S.* agent +working/mu);
    // Four, three and one: the rows and the sum below them.
    const jobs = [...rows.matchAll(/ (?:swarm of \d|agent) +(?:(\d+) )?working/gu)].map(
      ([, many]) => Number(many ?? 1),
    );
    expect(jobs).toEqual([4, 3, 1]);
    expect(frame()).toMatch(/asks first · 2 swarms, 8 agents working/u);
    expect(frame()).not.toMatch(/work on it|how this ran|running in background|Ctrl\+O: open one/u);
    // Directly below the box, an empty row, then the bottom rows.
    expect(below()).toHaveLength(6);
    expect(below().at(-1)).toBe("");
    expect(screen().at(-1)).toContain("asks first");
  });

  it("Down marks the first row and Up leads back, also with half a sentence in the box and while Omega works", async () => {
    const { work, rowsAreThere, frame, key, answer, markedRow } = await open();
    await work();
    await rowsAreThere();
    for (const words of ["", "and the ma"]) {
      if (words !== "") for (const letter of words) await key(letter, 3);
      await key(DOWN, 80);
      expect(frame()).toMatch(/❯ \S.*swarm of 5/u);
      await key(DOWN, 80);
      expect(frame()).not.toMatch(/❯ \S.*swarm of 5/u);
      expect(markedRow(), `${words}\n${frame()}`).toBeDefined();
      await key(UP, 80);
      await key(UP, 80);
      expect(markedRow()).toBeUndefined();
      if (words !== "") expect(messageBoxText(frame())).toBe(words);
      answer();
      await pause(150);
    }
  });

  it("Esc on a marked row stops nothing and asks nothing", async () => {
    const { work, rowsAreThere, frame, key, interrupt, markedRow } = await open();
    await work();
    await rowsAreThere();
    await key(DOWN);
    await key(ESC, 300);
    expect(markedRow()).toBeUndefined();
    expect(frame()).not.toMatch(/Stop (?:all|it)/u);
    expect(interrupt).not.toHaveBeenCalled();
    // The next Esc is the one of the chat: it asks first, where the person looks.
    await key(ESC, 300);
    expect(frame()).toMatch(/Stop all \d+ agents\?/u);
    expect(interrupt).not.toHaveBeenCalled();
    await key("x", 200);
    expect(frame()).not.toMatch(/Stop all \d+ agents\?/u);
  });

  it("what is typed on a marked row goes into the message, and Enter sends it whole", async () => {
    const { work, rowsAreThere, frame, key, submitted, answer, markedRow } = await open();
    await work();
    answer();
    await rowsAreThere();
    for (const letter of "and the ma") await key(letter, 3);
    await key(DOWN);
    expect(markedRow()).toBeDefined();
    for (const letter of "il?") await key(letter, 3);
    expect(markedRow()).toBeUndefined();
    await key(ENTER, 100);
    expect(submitted.at(-1)).toBe("and the mail?");
  });

  it("an open list of commands keeps its Down", async () => {
    const { work, rowsAreThere, frame, key } = await open();
    await work();
    await rowsAreThere();
    await key("/", 150);
    const marked = (): string => /^ *❯ (\/\S+)/mu.exec(frame())?.[1] ?? "";
    const first = marked();
    await key(DOWN, 150);
    expect(marked()).toMatch(/^\//u);
    expect(marked()).not.toBe(first);
  });

  it("hears several keys of one read one by one: Down, Down, Enter opens the second row and sends nothing", async () => {
    const { work, rowsAreThere, frame, key, submitted, below } = await open();
    await work();
    await rowsAreThere();
    for (const letter of "half a sent") await key(letter, 3);
    const second = below()[1]!.trim().split(/ {2,}/u)[0]!;
    await key(`${DOWN}${DOWN}${ENTER}`, 400);
    expect(submitted).toHaveLength(1);
    expect(frame()).toContain("half a sent");
    expect(frame()).toMatch(/Esc /u);
    expect(second).not.toBe("");
    expect(below().join("\n")).toContain("you are here");
  });

  it("an Esc and an arrow of one read lead back to writing and stop nothing", async () => {
    const { work, rowsAreThere, frame, key, interrupt } = await open();
    await work();
    await rowsAreThere();
    await key(DOWN);
    await key(`${ESC}${UP}`, 20);
    expect(frame()).not.toMatch(/Stop all/u);
    await pause(400);
    expect(interrupt).not.toHaveBeenCalled();
    expect(frame()).not.toMatch(/Stop all/u);
  });

  it("a click on each row opens that row, and Esc leads back", async () => {
    const { work, rowsAreThere, screen, frame, key, click, below, answer } = await open();
    await work();
    answer();
    await rowsAreThere();
    const box = messageBoxAt(screen());
    const names = below()
      .filter((line) => / (?:swarm of \d|agent) /u.test(line))
      .map((line) => line.replace(/^[ ✦]+/u, "").split(/ {2,}/u)[0]!);
    expect(names).toHaveLength(3);
    for (const name of names) {
      await click(
        screen().findIndex((line, at) => at > box && line.replace(/^[ ✦]+/u, "").startsWith(name)),
      );
      await vi.waitFor(() => expect(frame()).toContain("you are here"));
      expect(below().find((line) => line.includes("you are here"))).toContain(name);
      // The page stands in the place of the chat; the box and the rows have not moved.
      expect(messageBoxAt(screen())).toBe(box);
      for (let at = 0; at < 3 && frame().includes("you are here"); at += 1) await key(ESC, 200);
      expect(frame()).not.toContain("you are here");
      expect(messageBoxAt(screen())).toBe(box);
    }
  });

  it("Enter opens the marked row in the place of the chat, and Esc comes back to the same row", async () => {
    const { work, rowsAreThere, screen, frame, key, answer, markedRow } = await open();
    await work();
    answer();
    await rowsAreThere();
    const box = messageBoxAt(screen());
    await key(DOWN);
    await key(DOWN);
    const marked = markedRow()!.trim();
    await key(ENTER, 300);
    expect(frame()).toContain("Esc");
    expect(messageBoxAt(screen())).toBe(box);
    for (let at = 0; at < 3 && frame().includes("you are here"); at += 1) await key(ESC, 250);
    await vi.waitFor(() => expect(markedRow()?.trim().slice(0, 12)).toBe(marked.slice(0, 12)));
    await key(ESC, 200);
    expect(markedRow()).toBeUndefined();
  });

  it("behind the last row stands today's list with the steps, the files and the model", async () => {
    const { work, rowsAreThere, frame, key, answer } = await open();
    await work();
    answer();
    await rowsAreThere();
    for (let at = 0; at < 8 && !frame().includes("Files of this chat"); at += 1)
      await key(DOWN, 80);
    expect(frame()).toContain("All steps of this chat");
  });

  it("a question that comes while a row is marked takes none of the keys that were on their way", async () => {
    const { work, rowsAreThere, frame, key, ask, decisions } = await open();
    await work();
    await rowsAreThere();
    await key(DOWN);
    ask("card-1");
    await pause(30);
    await key(`${UP}${ENTER}`, 100);
    await key(ENTER, 200);
    expect(decisions).toEqual([]);
    expect(frame()).toContain("npm run probe");
    // Its rows have the place, and the bottom row goes on counting.
    expect(frame()).toMatch(/waiting for your answer · 2 swarms, \d agents working/u);
  });

  it.each([
    [80, 24],
    [120, 34],
    [221, 61],
  ])(
    "the box stands still over a whole run in %i x %i: it moves once when the rows come and once when they go",
    async (columns, rows) => {
      const { work, rowsAreThere, screen, done, answer, say, stdout, submitted, frame } =
        await open({ columns, rows });
      const places: number[] = [];
      stdout.onScreen = () => {
        const at = messageBoxAt(screen());
        if (at >= 0 && places.at(-1) !== at) places.push(at);
      };
      await work();
      await rowsAreThere();
      await pause(400);
      const there = places.at(-1);
      for (const [at, name] of ["cart", "mail", "tax", "login", "search"].entries()) {
        done("run-1", at, name);
        await pause(250);
      }
      for (const [at, name] of ["german", "french", "polish"].entries()) done("run-2", at, name);
      answer();
      await pause(1200);
      expect(places.at(-1)).toBe(there);
      // Alone the agent in the background still works; it ends, and the next message lets the rows go.
      expect(frame()).toMatch(/asks first/u);
      expect(places.length).toBeLessThanOrEqual(3);
      await say("thanks");
      await vi.waitFor(() => expect(submitted.at(-1)).toBe("thanks"));
    },
  );

  it("the text one reads further up does not move when the rows come", async () => {
    const { handlers, work, rowsAreThere, screen, key, frame } = await open();
    for (let part = 0; part < 6; part += 1)
      handlers().onMessage({
        id: `a${part}`,
        role: "assistant",
        text: Array.from({ length: 12 }, (_, at) => `line ${part}.${at}`).join("\n\n"),
      });
    await work();
    await key("\u001b[5~", 200);
    await key("\u001b[5~", 200);
    const top = (): string[] =>
      screen()
        .filter((line) => /line \d\.\d+$/u.test(line))
        .slice(0, 4);
    const before = [screen().findIndex((line) => /line \d\.\d+$/u.test(line)), ...top()];
    expect(before).toHaveLength(5);
    await rowsAreThere();
    await pause(300);
    expect([screen().findIndex((line) => /line \d\.\d+$/u.test(line)), ...top()], frame()).toEqual(
      before,
    );
  });

  it("what an agent found stays below the box when a message that already waited goes out", async () => {
    const { handlers, say, lane, answer, rowsAreThere, below, submitted, frame } = await open();
    await say("read the docs");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    lane("bg-1", "Read the docs");
    await rowsAreThere();
    await say("and the mail?");
    await vi.waitFor(() => expect(frame()).toContain("goes out next"));
    handlers().onTeamWatch?.({
      kind: "lane-end",
      at: Date.now(),
      id: "bg-1",
      how: "done",
      text: "Two pages are old.",
    });
    await vi.waitFor(() => expect(below().join("\n")).toContain("Two pages are old"));
    answer();
    await vi.waitFor(() => expect(submitted).toHaveLength(2));
    await pause(500);
    expect(below().join("\n")).toContain("Two pages are old");
    // The next one was begun when everybody could read it.
    answer("Yes.");
    await pause(100);
    await say("thanks");
    await vi.waitFor(() => expect(submitted).toHaveLength(3));
    await vi.waitFor(() => expect(below()).toHaveLength(0));
  });

  it("the last team of a chat stands there again when the chat is opened again, until the next message", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-rows-"));
    const place = {
      currentSessionId: () => "chat-a",
      teamLog: {
        directory: () => path.join(root, "tool-output", "chat-a"),
        mask: (line: string) => line,
      },
    };
    try {
      const first = await open({ more: place });
      await first.say("look at the shop");
      await vi.waitFor(() => expect(first.submitted).toHaveLength(1));
      first.swarm("run-1", ["cart", "mail"]);
      first.done("run-1", 0, "cart");
      first.done("run-1", 1, "mail");
      first.answer();
      await pause(300);
      for (const cleanup of cleanups.splice(0)) cleanup();
      const again = await open({ more: place, verbose: false });
      again.handlers().onTranscriptLoad?.([
        { id: "resumed-0", role: "user", text: "look at the shop" },
        { id: "resumed-1", role: "assistant", text: "Two things are missing." },
      ]);
      await vi.waitFor(
        () => expect(again.below().join("\n")).toMatch(/swarm of 2 +done/u),
        ROWS_COME,
      );
      await again.say("thanks");
      await vi.waitFor(() => expect(again.submitted).toEqual(["thanks"]));
      await vi.waitFor(() => expect(again.below()).toHaveLength(0));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a chat that nobody asked for agents has the box and the bottom rows of before", async () => {
    const { say, answer, below, frame, submitted } = await open();
    await say("what does this project do?");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    await pause(3500);
    expect(below()).toHaveLength(0);
    answer();
    await pause(300);
    expect(frame()).not.toMatch(/Down: open one|agents? working/u);
  });
});
