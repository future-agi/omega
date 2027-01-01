import { messageBoxAt } from "./message-box.test-helper.js";
/** A list that a person opens for a moment stands over the last rows of the chat: the input line keeps its place, and no row is lost or doubled. */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/** Ink paints nothing when it believes it runs in CI (read once at import), so it is pinned off before Ink loads. */
const savedCiEnv = vi.hoisted(() => {
  const saved = {
    CI: process.env.CI,
    CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION,
    TMUX: process.env.TMUX,
  };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  process.env.TMUX = "fixture"; // a terminal that is known to wrap its rows in a narrower window, as this one does
  return saved;
});
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { Terminal } from "@xterm/headless";
import { render } from "ink";
import { ChatApp } from "./App.js";
import { createScriptedController } from "./stories/story-helpers.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const OLDER = 60;
const ESC = "\u001b";
const BACKSPACE = "\u007f";
const CTRL_O = "\u000f";
const CTRL_T = "\u0014";
const CTRL_U = "\u0015";
const ENTER = "\r";

/** A terminal window: every byte Ink writes goes to a headless terminal of the same size. */
class Window extends EventEmitter {
  readonly isTTY = true;
  readonly terminal: Terminal;
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
    this.terminal = new Terminal({
      cols: columns,
      rows,
      scrollback: 2_000,
      allowProposedApi: true,
      convertEol: true,
    });
    for (let line = 1; line <= OLDER; line += 1) this.terminal.write(`older line ${line}.\n`);
  }
  write = (chunk: string): boolean => {
    this.terminal.write(chunk);
    return true;
  };
  resize(columns: number, rows: number): void {
    this.terminal.resize(columns, rows);
    Object.assign(this, { columns, rows });
    this.emit("resize");
  }
  private rowsFrom(first: number, count: number): string[] {
    const { active } = this.terminal.buffer;
    return Array.from(
      { length: count },
      (_, row) => active.getLine(first + row)?.translateToString(true) ?? "",
    );
  }
  screen = (): string[] => this.rowsFrom(this.terminal.buffer.active.baseY, this.rows);
  everything = (): string => this.rowsFrom(0, this.terminal.buffer.active.length).join("\n");
  /** Where the message box is, by its first row: the mark stands directly below the frame, and in a list below its title. */
  private box(): number {
    const screen = this.screen();
    return messageBoxAt(screen);
  }
  /** The row of the input line, counted from the lower edge: it is what the eye and the hand rest on. */
  input = (): number => this.screen().length - this.box();
  shows = (text: string): boolean => this.screen().some((row) => row.includes(text));
  hasBox = (): boolean => this.box() >= 0;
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
  press(chunk: string): void {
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

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const lines = (word: string, n: number): string =>
  Array.from({ length: n }, (_, i) => `- ${word}${i + 1}.`).join("\n");

async function chat(columns: number, rows: number) {
  const window = new Window(columns, rows);
  const keys = new Keys();
  let handlers: TuiEventHandlers | undefined;
  const controller = createScriptedController({});
  const start = controller.start.bind(controller);
  controller.start = (next) => {
    handlers = next;
    return start(next);
  };
  const app = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    {
      stdout: window as unknown as NodeJS.WriteStream,
      stderr: window as unknown as NodeJS.WriteStream,
      stdin: keys as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  cleanups.push(() => {
    app.unmount();
    app.cleanup();
    window.terminal.dispose();
  });
  await vi.waitFor(() => expect(handlers).toBeDefined());
  const until = (check: () => boolean) =>
    vi.waitFor(() => expect(check(), `${check} on\n${window.screen().join("\n")}`).toBe(true), {
      timeout: 8_000,
    });
  const say = async (id: string, text: string) => {
    handlers!.onMessage({ id, role: "assistant", text });
    await pause(200);
  };
  await say("a1", lines("a", 45));
  await until(() => window.shows("a45.") && window.hasBox());
  const press = async (chunk: string) => {
    keys.press(chunk);
    await pause(chunk === ESC ? 250 : 150);
  };
  /** Each of these rows stands in the terminal, its past included, exactly once. */
  const once = (word: string, n: number) => {
    const all = window.everything();
    const wrong = Array.from({ length: n }, (_, i) => `${word}${i + 1}.`)
      .map((row) => `${row} ${all.split(` ${row}`).length - 1}`)
      .filter((row) => !row.endsWith(" 1"));
    expect(wrong).toEqual([]);
  };
  const older = () => {
    const all = window.everything().split("\n");
    expect(all.filter((row) => /^older line \d+\.$/u.test(row))).toHaveLength(OLDER);
  };
  return { window, app, handlers: handlers!, press, once, older, until, say };
}

describe("a list over the chat", { timeout: 40_000 }, () => {
  it.each([20, 24, 40])("in a window of %i rows the input line keeps its place", async (rows) => {
    const { window, press, once, older, until } = await chat(100, rows);
    const place = window.input();
    const before = window.screen();
    await press("/");
    await until(() => window.shows("❯ /model"));
    expect(window.input()).toBe(place);
    for (const key of ["m", "o", BACKSPACE, BACKSPACE]) {
      await press(key);
      expect(window.input()).toBe(place);
    }
    await press(BACKSPACE);
    expect(window.input()).toBe(place);
    expect(window.shows("a45.")).toBe(true);
    // The chat stands there again as it was, row for row above the input.
    expect(window.screen().slice(0, rows - place - 1)).toEqual(before.slice(0, rows - place - 1));
    for (const [open, shown] of [
      [CTRL_O, "All steps"],
      [CTRL_T, "transcript"],
    ] as const) {
      await press(open);
      await until(() => window.shows(shown));
      await press(ESC);
      await until(() => window.hasBox());
      expect(window.input()).toBe(place);
    }
    once("a", 45);
    older();
  });

  it("what is printed while the list is open stands in the chat afterwards, once", async () => {
    const { window, press, once, older, say } = await chat(100, 24);
    const place = window.input();
    await press("/");
    await say("b1", lines("b", 3));
    await say("c1", lines("c", 30));
    expect(window.shows("❯ /model")).toBe(true);
    expect(window.input()).toBe(place);
    await press(BACKSPACE);
    expect(window.input()).toBe(place);
    expect(window.shows("c30.")).toBe(true);
    for (const [word, n] of [
      ["a", 45],
      ["b", 3],
      ["c", 30],
    ] as const)
      once(word, n);
    older();
  });

  it("an answer that is still being written ends while the list is open", async () => {
    const { window, press, once, handlers, until } = await chat(100, 24);
    const place = window.input();
    handlers.onStatus({ busy: true, statusLabel: "thinking" });
    handlers.onStreamDelta(`${lines("b", 25)}\n`);
    await until(() => window.shows("b25."));
    await press("/");
    handlers.onMessage({ id: "a-final-1", role: "assistant", text: lines("b", 25) });
    handlers.onStreamEnd();
    handlers.onStatus({ busy: false, statusLabel: "ready" });
    await pause(300);
    await press(BACKSPACE);
    await until(() => window.shows("b25."));
    expect(window.input()).toBe(place);
    once("b", 25);
  });

  it.each([0, 6, 15])(
    "the question that Omega works on stays on the screen over a running answer of %i rows, and nothing above the list moves",
    async (count) => {
      const { window, press, once, older, handlers, until } = await chat(100, 24);
      const place = window.input();
      handlers.onMessage({ id: "u1", role: "user", text: "Why is the checkout slow?" });
      handlers.onStatus({ busy: true, statusLabel: "thinking" });
      if (count > 0) handlers.onStreamDelta(`${lines("b", count)}\n`);
      const asked = () => window.screen().filter((row) => row.includes("Why is the checkout slow?")).length;
      await until(() => asked() === 1 && (count === 0 || window.shows(`b${count}.`)));
      for (const key of ["/theme", ENTER]) await press(key);
      await until(() => !window.hasBox());
      await pause(300);
      expect(asked(), window.screen().join("\n")).toBe(1);
      const above = () => window.screen().slice(0, window.screen().findIndex((row) => row.includes("Why is the checkout slow?")));
      const [before, more] = [above(), Array.from({ length: 10 }, (_, i) => `- b${count + i + 1}.`).join("\n")];
      handlers.onStreamDelta(`${more}\n`);
      await pause(500);
      expect(asked()).toBe(1);
      if (count > 0) expect(above()).toEqual(before);
      await press(ESC);
      await until(() => window.hasBox());
      handlers.onMessage({ id: "a-final-1", role: "assistant", text: lines("b", count + 10) });
      handlers.onStreamEnd();
      handlers.onStatus({ busy: false, statusLabel: "ready" });
      // Longer than the window, so its beginning stands there only once the whole answer is printed.
      await until(() => window.everything().includes(" b1.") && window.shows(`b${count + 10}.`));
      expect(window.input()).toBe(place);
      once("b", count + 10);
      expect(window.everything().split("Why is the checkout slow?")).toHaveLength(2);
      older();
    },
  );

  it.each([
    ["narrower and lower", 75, 18],
    ["only lower", 100, 18],
    ["larger", 120, 34],
  ])("the window becomes %s while the list is open", async (_how, columns, rows) => {
    const { window, press, once, older, until, say } = await chat(100, 24);
    await press("/");
    window.resize(columns, rows);
    await pause(700);
    await until(() => window.shows("❯ /model"));
    await press(BACKSPACE);
    await until(() => window.shows("a45."));
    once("a", 45);
    older();
    // How many rows stand above the frame after a change of size is known for sure again with the next answer.
    await say("b1", lines("b", 30));
    const place = window.input();
    await press("/");
    expect(window.input()).toBe(place);
    await press(BACKSPACE);
    expect(window.input()).toBe(place);
    once("b", 30);
    older();
  });

  it("rows from before Omega are never covered: a young chat gives what it has", async () => {
    const window = new Window(100, 24);
    const keys = new Keys();
    const app = render(
      <ChatApp
        controller={createScriptedController({})}
        initialStatus={STATUS}
        keymapStore={{ load: () => ({}), save: () => {} }}
        detectReusableLogins={() => []}
      />,
      {
        stdout: window as unknown as NodeJS.WriteStream,
        stderr: window as unknown as NodeJS.WriteStream,
        stdin: keys as unknown as NodeJS.ReadStream,
        exitOnCtrlC: false,
        patchConsole: false,
      },
    );
    cleanups.push(() => {
      app.unmount();
      app.cleanup();
      window.terminal.dispose();
    });
    await vi.waitFor(() => expect(window.shows("Ask anything")).toBe(true), { timeout: 8_000 });
    for (const key of ["/", BACKSPACE, "/", ESC]) {
      keys.press(key);
      await pause(250);
    }
    const all = window.everything().split("\n");
    expect(all.filter((row) => /^older line \d+\.$/u.test(row))).toHaveLength(OLDER);
  });

  it.each([
    ["the / list", "/", "❯ /model"],
    ["the list of steps", CTRL_O, "All steps"],
  ])(
    "a question that comes while %s is open finds the chat whole above it, and so does its end",
    async (_name, open, shown) => {
      const { window, press, once, older, handlers, until } = await chat(100, 40);
      await press(open);
      await until(() => window.shows(shown));
      expect(window.shows("a45.")).toBe(false);
      handlers.onApproval({
        id: "run-1",
        command: "npm run migrate",
        risk: "high",
        allowedDecisions: ["deny", "once"],
        workspaceContained: true,
        fromLocalGate: true,
      });
      await until(() => window.shows("npm run migrate"));
      await pause(300);
      // The chat above the card is what the person decides on: its last row stands right there.
      const rows = window.screen().filter((row) => row.trim() !== "" && !/^ *[▌●╭┌▄]/u.test(row));
      const card = rows.findIndex((row) => row.includes("Omega wants to run npm run migrate"));
      expect(card).toBeGreaterThan(0);
      expect(rows.slice(0, card).at(-1)).toContain("a45.");
      once("a", 45);
      handlers.onApprovalResolved?.("run-1");
      await until(() => window.shows(shown));
      expect(window.shows("npm run migrate")).toBe(false);
      await press(ESC);
      await press(CTRL_U);
      await until(() => window.shows("a45.") && window.hasBox());
      once("a", 45);
      older();
    },
  );

  it("the themes to choose from are such a list too", async () => {
    const { window, press, once, older, until } = await chat(100, 24);
    const place = window.input();
    for (const key of ["/theme", ENTER]) await press(key);
    await until(() => !window.hasBox());
    expect(window.shows("a45.")).toBe(false);
    await press(ESC);
    await until(() => window.hasBox());
    expect(window.input()).toBe(place);
    once("a", 45);
    older();
  });

  it("the chat is whole when Omega ends with the list open", async () => {
    const { window, press, once, older, app } = await chat(100, 24);
    await press("/");
    app.unmount();
    await pause(100);
    expect(window.shows("a45.")).toBe(true);
    once("a", 45);
    older();
  });

  it("Hindi and emoji of several parts in the last rows", async () => {
    const { window, press, say } = await chat(100, 24);
    await say(
      "h1",
      Array.from(
        { length: 12 },
        (_, i) => `- h${i + 1}. यह एक लंबी पंक्ति है क्षेत्र 👩‍👩‍👧‍👦 🇮🇳 अंत`,
      ).join("\n"),
    );
    const [place, before] = [window.input(), window.screen()];
    await press("/");
    await press(BACKSPACE);
    expect(window.input()).toBe(place);
    expect(window.screen().slice(0, 24 - place - 1)).toEqual(before.slice(0, 24 - place - 1));
  });
});
