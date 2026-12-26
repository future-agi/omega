/** The approval card and the folder question in the whole chat, drawn in a terminal of a few rows. */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

/** Ink paints nothing when it believes it runs in CI (read once at import), so it is pinned off before Ink loads. */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { render } from "ink";
import { buildTrustCeremony, savedDirectoryTrustDecision } from "../directory-trust.js";
import { ChatApp } from "./App.js";
import { cardsOfTheGate } from "./components/approval-small-window.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { keyAlone, promptTakesEnter } from "./prompt-ready.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** A terminal window: every byte Ink writes goes to a headless terminal of the same size. */
class Window extends EventEmitter {
  readonly isTTY = true;
  readonly terminal: Terminal;
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
    this.terminal = new Terminal({ cols: columns, rows, allowProposedApi: true, convertEol: true });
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
  /** What can be seen now, without what has scrolled away. */
  screen(): string {
    const { active } = this.terminal.buffer;
    const rows = Array.from(
      { length: this.rows },
      (_, row) => active.getLine(active.baseY + row)?.translateToString(true) ?? "",
    );
    return rows.join("").replace(/[\s║╔╗╚╝═]/gu, "");
  }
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
  async press(chunk: string): Promise<void> {
    this.pending = chunk;
    this.emit("readable");
    await keyAlone();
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
let cards: Awaited<ReturnType<typeof cardsOfTheGate>>;
beforeAll(async () => {
  cards = await cardsOfTheGate();
});
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function show(columns: number, rows: number, chat: Parameters<typeof render>[0]) {
  const window = new Window(columns, rows);
  const keys = new Keys();
  const app = render(chat, {
    stdout: window as unknown as NodeJS.WriteStream,
    stderr: window as unknown as NodeJS.WriteStream,
    stdin: keys as unknown as NodeJS.ReadStream,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanups.push(() => {
    app.unmount();
    app.cleanup();
    window.terminal.dispose();
  });
  return { window, keys };
}

/** The marked yes on the question, or on the small card where the window has no room for the question. */
const YES_MARKED = /❯Yes|1yes/u;
const NO_SHOWN = /(?:chat|❯Yes)No|escno/u;

async function ask(columns: number, rows: number) {
  const answers: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(next) {
      handlers = next;
      next.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit() {},
    interrupt() {},
    resolveApproval(_id, decision) {
      answers.push(decision);
    },
  };
  const { window, keys } = show(
    columns,
    rows,
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
    />,
  );
  await vi.waitFor(() => expect(handlers).toBeDefined());
  handlers!.onStatus({ busy: true, statusLabel: "working" });
  handlers!.onApproval(cards["one line"]);
  await vi.waitFor(() => expect(window.screen()).toMatch(YES_MARKED), { timeout: 8_000 });
  return { window, keys, answers };
}

it.each([
  [40, 8],
  [80, 10],
  [60, 15],
])(
  "a change of one line stands on the screen with its choices, and 1 allows it, at %ix%i",
  async (columns, rows) => {
    const { window, keys, answers } = await ask(columns, rows);
    for (const part of ["src/app.ts", "-constvalue20=20;", "+constvalue20=21;"])
      expect(window.screen()).toContain(part);
    expect(window.screen()).toMatch(NO_SHOWN);
    await promptTakesEnter();
    await keys.press("1");
    expect(answers).toEqual(["once"]);
  },
  20_000,
);

it.each([
  [60, 8],
  [70, 8],
  [80, 8],
])(
  "the choice says what it covers besides wherever the sentence has no row: %ix%i",
  async (columns, rows) => {
    const { window } = await ask(columns, rows);
    expect(window.screen()).toContain("-constvalue20=20;");
    expect(window.screen()).toContain("+constvalue20=21;");
    expect(window.screen()).toMatch(/alleditsandwhatnpmtestruns|can(?:also)?changewhattheyrun/u);
  },
  20_000,
);

it("where the change needs the row of what the wider yes covers besides, the choice says it, and v shows the sentence", async () => {
  expect(cards["one line"].yes?.alsoOf).toBe("what npm test runs");
  const { window, keys } = await ask(40, 8);
  expect(window.screen()).toContain("+constvalue20=21;");
  expect(window.screen()).toContain("2alleditsandwhatnpmtestruns");
  await promptTakesEnter();
  let seen = "";
  await keys.press("v");
  for (let page = 0; page < 12 && !seen.includes("whattheyrun"); page += 1) {
    seen += window.screen();
    await keys.press(" ");
  }
  expect(seen).toContain("whattheyrun");
}, 20_000);

it("the marked choice stays the same when the window gets few rows", async () => {
  const { window, keys, answers } = await ask(120, 40);
  window.resize(60, 12);
  await vi.waitFor(() => expect(window.screen()).toContain("❯Yes"), { timeout: 8_000 });
  expect(window.screen().split("❯")).toHaveLength(2);
  await promptTakesEnter();
  await keys.press("\r");
  expect(answers).toEqual(["once"]);
}, 20_000);

it("a folder can be trusted in a window of eight rows, and the answer is kept", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-small-trust-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "shop");
  mkdirSync(folder);
  const env = { OMEGA_HOME: path.join(root, "home") } as NodeJS.ProcessEnv;
  const { window, keys } = show(
    40,
    8,
    <ChatApp
      controller={createMockTuiController()}
      initialStatus={STATUS}
      trustCeremony={buildTrustCeremony({ workspaceRoot: folder, homeDir: "/home/dev" })}
      workspaceRoot={folder}
      env={env}
    />,
  );
  for (const part of [
    /Doyoutrustthefoldershop/u,
    /❯Yes/u,
    /Notnow/u,
    /Itcanthenrun|Omegathenfollows/u,
  ])
    await vi.waitFor(() => expect(window.screen()).toMatch(part), { timeout: 8_000 });
  await promptTakesEnter();
  await keys.press("1");
  await keys.press("\r");
  await vi.waitFor(
    () => expect(savedDirectoryTrustDecision({ workspaceRoot: folder, env })).toBe("trusted"),
    { timeout: 8_000 },
  );
}, 30_000);
