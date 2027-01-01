/** The steps of a message open and close in the chat itself, by the mouse and by a key, and the screen stays as high as it was. */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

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

// The accessible transcript uses the text rows instead of the interactive work card.
vi.mock("./preferences.js", async (original) => {
  const prefs = await original<typeof import("./preferences.js")>();
  return { ...prefs, memoryTuiPreferencesStore: () => prefs.memoryTuiPreferencesStore({ motion: "off", theme: "plain", skin: "mono" }) };
});

import { Terminal } from "@xterm/headless";
import { render as inkRender } from "ink";
import { ChatApp } from "./App.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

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
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const CTRL_N = "\u000e";

let close: (() => void) | undefined;
afterEach(() => {
  close?.();
  close = undefined;
});

async function open(rows = 40, columns = 100) {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, scrollback: 0 });
  const keys = new Keys();
  let handlers: TuiEventHandlers | undefined;
  const controller = {
    start: async (given: TuiEventHandlers) => {
      handlers = given;
      given.onStatus(STATUS);
    },
    submit() {},
    interrupt() {},
    resolveApproval() {},
    stop() {},
  } as unknown as ChatTuiController;
  const app = inkRender(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={columns}
      rows={rows}
      fullscreen
      env={{ HOME: "/nowhere/steps", OMEGA_HOME: "/nowhere/steps/.omega" }}
    />,
    {
      stdout: new Screen(columns, rows, terminal) as unknown as NodeJS.WriteStream,
      stdin: keys as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      maxFps: 1_000,
    },
  );
  close = () => {
    app.unmount();
    terminal.dispose();
  };
  await vi.waitFor(() => expect(handlers).toBeDefined());
  const lines = (): string[] =>
    Array.from({ length: rows }, (_, row) =>
      (terminal.buffer.active.getLine(row)?.translateToString(true) ?? "").trimEnd(),
    );
  const screen = (): string => lines().join("\n");
  /** Presses and lets go of the button on the first cell of these words. */
  const click = async (words: string | RegExp): Promise<void> => {
    const at = lines().findIndex((line) => line.search(words) >= 0);
    expect(at, `${words} stands on the screen:\n${screen()}`).toBeGreaterThanOrEqual(0);
    const col = (lines()[at] ?? "").search(words) + 1;
    keys.type(`\u001b[<0;${col};${at + 1}M`);
    await pause(30);
    keys.type(`\u001b[<0;${col};${at + 1}m`);
    await pause(700); // two clicks close together mark a word
  };
  let asked = 0;
  const turn = async (
    steps: readonly (readonly [command: string, output: string, state?: "failed"])[],
  ): Promise<void> => {
    const h = handlers;
    asked += 1;
    h?.onMessage({ id: `u-${asked}`, role: "user", text: `message ${asked}` });
    h?.onStatus({ busy: true, statusLabel: "thinking" });
    for (const [at, [command, output, state = "ok"]] of steps.entries()) {
      const id = `c-${asked}-${at}`;
      h?.onTool({ id, name: "shell", state: "running", detail: command });
      h?.onTool({
        id,
        name: "shell",
        state,
        detail: command,
        output,
        summary: state === "ok" ? "exit 0" : "exit 1",
      });
    }
    h?.onMessage({ id: `a-final-${asked}`, role: "assistant", text: `Answer ${asked}.` });
    h?.onStatus({ busy: false, statusLabel: "ready" });
    await vi.waitFor(() => expect(screen()).toContain(`Answer ${asked}.`), { timeout: 4_000 });
    await pause(150);
  };
  return {
    screen,
    lines,
    click,
    turn,
    press: async (key: string) => {
      keys.type(key);
      await pause(150);
    },
  };
}

const THREE = [
  ["ls src", "cart.ts\nbasket.ts"],
  ["cat package.json", '{ "name": "shop" }'],
  ["npm test", "Tests  3 passed (3)"],
] as const;

describe("the steps of a message, in the chat itself", () => {
  it("a click opens them, a click on one opens its output, and the same clicks close both", async () => {
    const chat = await open();
    await chat.turn(THREE);
    expect(chat.screen()).toMatch(/▸ 3 steps/u);
    expect(chat.screen()).not.toContain("basket.ts");
    const closed = chat.screen();
    await chat.click(/▸ 3 steps/u);
    expect(chat.screen()).toMatch(
      /▾ 3 steps\n *▸ 1 {2}Ran ls src.*\n *▸ 2 {2}.*package\.json.*\n *▸ 3 {2}Ran npm test/u,
    );
    expect(chat.screen()).toContain("Answer 1."); // still the chat, not a list over it
    expect(chat.screen()).not.toContain("All steps");
    await chat.click(/ls src/u);
    expect(chat.screen()).toMatch(/▾ 1 {2}Ran ls src.*\n *cart\.ts\n *basket\.ts\n *▸ 2/u);
    await chat.click(/npm test/u); // one output is open at a time
    expect(chat.screen()).not.toContain("basket.ts");
    expect(chat.screen()).toMatch(/▾ 3 {2}Ran npm test.*\n *Tests {2}3 passed/u);
    await chat.click(/npm test/u);
    expect(chat.screen()).toMatch(/▸ 3 {2}Ran npm test/u);
    await chat.click(/▾ 3 steps/u);
    expect(chat.screen()).toBe(closed);
  }, 30_000);

  it("Ctrl+N opens the newest ones, with the step that failed, and closes them again", async () => {
    const chat = await open();
    await chat.turn(THREE);
    await chat.turn([
      ["npm run lint", "src/cart.ts 4:1 no-unused-vars", "failed"],
      ["ls", "README.md"],
    ]);
    const closed = chat.screen();
    await chat.press(CTRL_N);
    expect(chat.screen()).toMatch(/▾ \d+ {2}.*npm run lint.*\n *src\/cart\.ts 4:1 no-unused-vars/u);
    expect(chat.screen()).toMatch(/▸ 3 steps/u); // those of the message before stay closed
    await chat.press(CTRL_N);
    expect(chat.screen()).toBe(closed);
  }, 30_000);

  it("a step of the first message opens in its own place", async () => {
    const chat = await open();
    await chat.turn(THREE);
    await chat.turn([["ls docs", "guide.md"]]);
    await chat.click(/▸ 3 steps/u);
    await chat.click(/ls src/u);
    const rows = chat.screen();
    expect(rows.indexOf("basket.ts")).toBeGreaterThanOrEqual(0);
    expect(rows.indexOf("basket.ts")).toBeLessThan(rows.indexOf("Answer 1."));
    expect(rows.indexOf("basket.ts")).toBeLessThan(rows.indexOf("Answer 2."));
  }, 30_000);
});

describe("the height of the screen", () => {
  const many = Array.from(
    { length: 300 },
    (_, at) =>
      [
        `node job-${at}.js`,
        Array.from({ length: 400 }, (_line, n) => `row ${n} of ${at}`).join("\n"),
      ] as const,
  );
  it.each([
    [40, 100],
    [24, 80],
    [16, 60],
  ])(
    "300 steps of 400 lines take a part of %i rows, closed and opened",
    async (rows, columns) => {
      const chat = await open(rows, columns);
      await chat.turn(many);
      expect(chat.screen()).toMatch(/▸ 300 steps/u);
      await chat.press(CTRL_N);
      expect(chat.lines()).toHaveLength(rows);
      const opened = chat
        .lines()
        .filter((line) => /[▸▾] \d+ {2}|row \d+ of|more lines? above|300 steps/u.test(line));
      expect(opened.length).toBeLessThanOrEqual(Math.max(6, Math.floor(rows / 2)));
      expect(chat.screen()).toContain("row 399 of 299"); // its end
      expect(chat.screen()).toMatch(/more lines above · \/steps 300 shows all/u);
      expect(chat.screen()).toMatch(/of 300 steps · Ctrl\+O shows all/u);
      expect(chat.screen()).toContain("Ask anything"); // the message box stays
    },
    40_000,
  );

  it("each step is one line, also in a window of 40 columns", async () => {
    const chat = await open(30, 40);
    await chat.turn([
      ["npm run lint -- --max-warnings 0", "src/cart.ts 4:1 no-unused-vars", "failed"],
      ["cat package.json", '{ "name": "shop" }'],
    ]);
    await chat.press(CTRL_N);
    const at = chat.lines().findIndex((line) => line.includes("▾ 2 steps"));
    expect(chat.lines().slice(at + 1, at + 4)).toEqual([
      expect.stringMatching(/^ *▾ 1 {2}\S+ npm run .*…/u),
      expect.stringMatching(/^ *src\/cart\.ts 4:1 no-/u),
      expect.stringMatching(/^ *(?:▸ 2 {2}Ran cat |unused-vars)/u),
    ]);
    expect(chat.screen()).toMatch(/▸ 2 {2}Ran cat /u);
  }, 20_000);
});
