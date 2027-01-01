/** The ways back to the newest line of the full-screen chat, by the whole App: what is sent is seen at the end, wherever one read before. */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, expect, it, vi } from "vitest";

const saved = vi.hoisted(() => {
  // Ink draws nothing between where it takes itself for a build machine.
  const env = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  Object.assign(process.env, { CI: "false", CONTINUOUS_INTEGRATION: "false" });
  return env;
});
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

import { Terminal } from "@xterm/headless";
import { render } from "ink";
import { ChatApp } from "./App.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
});
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

/** A TTY-shaped stdout that feeds every byte Ink writes into a headless terminal of the same size. */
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

const ESC = String.fromCharCode(27);
const PAGE_UP = `${ESC}[5~`;
const ANSWER = Array.from({ length: 80 }, (_, at) => `the line ${at} of the answer`).join("\n\n");

async function readsFurtherUp(hasMouse = false) {
  const terminal = new Terminal({ cols: 100, rows: 30, allowProposedApi: true, convertEol: true });
  terminal.write(`${ESC}[?1049h${ESC}[H`);
  const stdout = new TerminalStdout(100, 30, terminal) as unknown as NodeJS.WriteStream;
  const stdin = new KeyStdin();
  const submitted: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(given) {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit: (text) => void submitted.push(text),
    interrupt() {},
    resolveApproval() {},
  };
  const status = {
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
  const app = render(
    <ChatApp
      controller={controller}
      initialStatus={status}
      columns={100}
      rows={30}
      fullscreen
      env={{ OMEGA_TUI_FULLSCREEN_MOUSE: hasMouse ? "1" : "0" }}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
    {
      stdout,
      stderr: stdout,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  cleanups.push(() => {
    app.unmount();
    app.cleanup();
    terminal.dispose();
  });
  const screen = (): string =>
    Array.from(
      { length: 30 },
      (_, at) =>
        terminal.buffer.active
          .getLine(terminal.buffer.active.baseY + at)
          ?.translateToString(true) ?? "",
    ).join("\n");
  const shows = (words: string | RegExp) =>
    vi.waitFor(() => expect(screen()).toMatch(words), { timeout: 10_000 });
  const key = async (chunk: string): Promise<void> => {
    stdin.type(chunk);
    await new Promise((resolve) => setTimeout(resolve, 60));
  };
  await shows("Ask anything");
  handlers!.onMessage({ id: "a1", role: "assistant", text: ANSWER });
  await shows("the line 79 of");
  for (let page = 0; page < 3; page += 1) await key(PAGE_UP);
  await vi.waitFor(() => expect(screen()).not.toContain("the line 79 of"));
  return { key, screen, shows, submitted, handlers: handlers! };
}

it("a message that is sent goes to the newest line, and the answer to it is followed", async () => {
  const { key, shows, submitted, handlers } = await readsFurtherUp();
  await key("one more thing");
  await key("\r");
  await vi.waitFor(() => expect(submitted).toEqual(["one more thing"]));
  await shows("the line 79 of");
  handlers.onMessage({
    id: "a2",
    role: "assistant",
    text: `${ANSWER.replaceAll("answer", "second")}\n\nthe very last words`,
  });
  await shows("the very last words");
});

it.each([
  ["End", `${ESC}[4~`],
  ["Enter in an empty box", "\r"],
  ["Ctrl+Down", `${ESC}[1;5B`],
  ["Alt+Down", `${ESC}[1;3B`],
])("%s goes there at once, and what comes next is followed", async (_, keys) => {
  const { key, shows, handlers } = await readsFurtherUp();
  await key(keys);
  await shows("the line 79 of");
  handlers.onMessage({ id: "a2", role: "assistant", text: "words that came later" });
  await shows("words that came later");
});

/** The row of the way back and the row of the message box, counted from 0. */
const places = (screen: string): readonly [pill: number, box: number] => {
  const rows = screen.split("\n");
  return [
    rows.findIndex((row) => row.includes("\u2193")),
    rows.findIndex((row) => row.includes("Ask anything")),
  ];
};
const BACK = /^ *\u2193 Jump to bottom \(End\) *$/mu;
const NEWS = /^ *\u2193 New messages \u00b7 Jump to bottom \(End\) *$/mu;

it.each([
  ["End", `${ESC}[4~`],
  ["Ctrl+Down", `${ESC}[1;5B`],
  ["Alt+Down", `${ESC}[1;3B`],
  ["a click on the pill", "click"],
])(
  "%s takes the pill and its news away together, and no row moves",
  async (_, keys) => {
    const { key, shows, screen, handlers } = await readsFurtherUp(true);
    const jump = async (): Promise<void> => {
      if (keys !== "click") return key(keys);
      const [pill] = places(screen());
      const col = screen().split("\n")[pill]!.indexOf("Jump") + 1;
      await key(`${ESC}[<0;${col};${pill + 1}M`);
      await key(`${ESC}[<0;${col};${pill + 1}m`);
    };
    await shows(BACK);
    const [pill, box] = places(screen());
    // Two answers and the person's own words: one pill with one sentence, in the same row, over the same box.
    handlers.onMessage({ id: "a2", role: "assistant", text: "words that came later" });
    await shows(NEWS);
    handlers.onMessage({ id: "a3", role: "assistant", text: "and more of them" });
    await key("");
    expect(
      screen()
        .split("\n")
        .filter((row) => /\u2193|New message/u.test(row)),
    ).toHaveLength(1);
    expect(places(screen())).toEqual([pill, box]);
    await jump();
    await shows("and more of them");
    expect(screen()).not.toContain("\u2193");
    expect(places(screen())[1]).toBe(box);
    // What was seen at the end is no news for who goes up again.
    await key(PAGE_UP);
    await shows(BACK);
    expect(screen()).not.toMatch(/New message/u);
  },
  30_000,
);

it("the pill hears of an answer that begins below, though nothing else of the App is drawn for it, and is quiet once it is read", async () => {
  const { key, shows, screen, handlers } = await readsFurtherUp();
  await shows(BACK);
  handlers.onStatus({ statusLabel: "working", busy: true });
  handlers.onStreamDelta("the first words of the next one\n");
  await shows(NEWS);
  handlers.onStreamEnd();
  handlers.onStatus({ statusLabel: "ready", busy: false, settledTurn: true });
  await shows(NEWS);
  await key(`${ESC}[4~`);
  await shows("the first words of the next one");
  expect(screen()).not.toContain("\u2193");
}, 30_000);
