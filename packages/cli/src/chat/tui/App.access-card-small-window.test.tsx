/** The card after a sign-in ended, in the whole chat, drawn in a terminal of a few rows. */
import { EventEmitter } from "node:events";
import { afterAll, afterEach, expect, it, vi } from "vitest";

/** Ink paints nothing when it believes it runs in CI (read once at import), so it is pinned off before Ink loads. */
const savedCiEnv = vi.hoisted(() => {
  const saved = { CI: process.env.CI, CONTINUOUS_INTEGRATION: process.env.CONTINUOUS_INTEGRATION };
  process.env.CI = "false";
  process.env.CONTINUOUS_INTEGRATION = "false";
  return saved;
});

import { Terminal } from "@xterm/headless";
import { render } from "ink";
import type { AccessChoice } from "../ended-access.js";
import { ChatApp } from "./App.js";
import { planAccessCard } from "./components/access-card-layout.js";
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
  /** What can be seen now, row by row, without what has scrolled away. */
  screen(): string[] {
    const { active } = this.terminal.buffer;
    return Array.from(
      { length: this.rows },
      (_, row) => active.getLine(active.baseY + row)?.translateToString(true) ?? "",
    );
  }
  text = (): string => this.screen().join("").replace(/\s/gu, "");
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
const paid = (maker: string, model: string, variable: string): string =>
  `Go on with ${maker} (${model}), each request charged to the key in ${variable}`;
const OPENAI = paid("OpenAI", "gpt-6.2-sol", "OPENAI_API_KEY");
const GROQ = paid("Groq", "openai/gpt-oss-120b", "GROQ_API_KEY");
const CHOICES: readonly AccessChoice[] = [
  { kind: "sign-in", label: "Sign in to Claude again", account: true },
  { kind: "go-on", label: OPENAI, vendor: "openai", model: "gpt-6.2-sol" },
  { kind: "go-on", label: GROQ, vendor: "groq", model: "openai/gpt-oss-120b" },
  { kind: "not-now", label: "Not now" },
];
const letters = (text: string): string => text.replace(/\s/gu, "");

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((clean) => clean()));
afterAll(() => {
  for (const [key, value] of Object.entries(savedCiEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function ask(rows: number, columns: number, choices = CHOICES) {
  const chosen: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(next) {
      handlers = next;
      next.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit() {},
    interrupt() {},
    resolveApproval() {},
    dismissAccessQuestion() {
      chosen.push("not now");
      handlers?.onAccessQuestion?.(undefined);
    },
    async switchModel(vendor) {
      chosen.push(vendor);
      handlers?.onAccessQuestion?.(undefined);
      return { ok: true, vendor, model: "a-model", providerId: vendor };
    },
  };
  const window = new Window(columns, rows);
  const keys = new Keys();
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
  handlers!.onAccessQuestion?.({ vendor: "anthropic", choices, waits: 1 });
  await vi.waitFor(() => expect(window.text()).toContain(`❯${choices.length}Notnow`), {
    timeout: 8_000,
  });
  return { window, keys, chosen };
}

it.each([
  [8, 40],
  [8, 60],
  [8, 80],
  [12, 60],
  [15, 60],
])(
  "every choice stands on the screen, and the marked one says who pays, at %ix%i",
  async (rows, columns) => {
    const { window, keys, chosen } = await ask(rows, columns);
    const starts = [
      "1  Sign in to Claude again",
      "2  Go on with OpenAI",
      "3  Go on with Groq",
      "4  Not now",
    ];
    for (const start of starts) expect(window.screen().join("\n")).toContain(start);
    await promptTakesEnter();
    for (const [key, label] of [
      ["3", GROQ],
      ["2", OPENAI],
    ] as const) {
      await keys.press(key);
      await vi.waitFor(() => expect(window.text()).toContain(letters(`❯ ${key}  ${label}`)));
      for (const start of starts) expect(window.screen().join("\n")).toContain(start);
    }
    expect(chosen).toEqual([]);
    await keys.press("\r");
    await vi.waitFor(() => expect(chosen).toEqual(["openai"]));
  },
);

it("takes no choice that was cut: a number with Enter right behind it marks it, and the next Enter takes it", async () => {
  const { window, keys, chosen } = await ask(8, 40);
  await promptTakesEnter();
  await keys.press("2\r");
  expect(chosen).toEqual([]);
  await vi.waitFor(() => expect(window.text()).toContain(letters(`❯ 2  ${OPENAI}`)));
  await keys.press("\r");
  await vi.waitFor(() => expect(chosen).toEqual(["openai"]));
});

it("the mark and every choice stay when the window gets few rows, and esc is not now", async () => {
  const { window, keys, chosen } = await ask(40, 100);
  await promptTakesEnter();
  await keys.press("3");
  window.resize(40, 8);
  await vi.waitFor(() => expect(window.text()).toContain(letters(`❯ 3  ${GROQ}`)), {
    timeout: 8_000,
  });
  for (const start of ["1  Sign in", "2  Go on with OpenAI", "4  Not now"])
    expect(window.screen().join("\n")).toContain(start);
  await promptTakesEnter();
  await keys.press("\u001b");
  await vi.waitFor(() => expect(chosen).toEqual(["not now"]));
});

it("counts the choices that have no row, and says when not even the marked one fits", () => {
  const texts = [...CHOICES, ...CHOICES].map(({ label }, index) => `  ${index + 1}  ${label}`);
  const plan = (at: number, rows: number, draft = false) =>
    planAccessCard({
      texts,
      short: texts[at]!,
      at,
      title: "How do you want to go on?",
      footer: "keys",
      says: false,
      columns: 40,
      rows,
      draft,
    });
  expect(plan(1, 8)).toMatchObject({ shown: [0, 1, 2], hidden: 5, title: false, footer: false });
  expect(plan(1, 8, true)).toMatchObject({ shown: [0, 1], hidden: 6 });
  expect(plan(7, 8)).toMatchObject({ shown: [3, 4, 5, 6, 7], hidden: 3 });
  expect(plan(1, 4)).toMatchObject({ shown: [1], cut: true, hidden: 7 });
  expect(plan(1, 60)).toMatchObject({ whole: true, hidden: 0 });
});
