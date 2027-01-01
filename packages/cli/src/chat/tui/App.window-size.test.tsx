/** Every question of the full screen while the window changes its size, with sixty lines in the terminal from before Omega. */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { ChatApp, type ChatAppProps } from "./App.js";
import { createScriptedController } from "./stories/story-helpers.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const OLDER = 60;

/** A terminal window: every byte Ink writes goes to a headless terminal of the same size. */
class Window extends EventEmitter {
  readonly isTTY = true;
  readonly terminal: Terminal;
  written = "";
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
    this.written += chunk;
    this.terminal.write(chunk);
    return true;
  };
  resize(columns: number, rows: number): void {
    this.terminal.resize(columns, rows);
    Object.assign(this, { columns, rows });
    this.emit("resize");
  }
  private rowsFrom(first: number, count: number): string {
    const { active } = this.terminal.buffer;
    return Array.from(
      { length: count },
      (_, row) => active.getLine(first + row)?.translateToString(true) ?? "",
    ).join("\n");
  }
  screen = (): string => this.rowsFrom(this.terminal.buffer.active.baseY, this.rows);
  everything = (): string => this.rowsFrom(0, this.terminal.buffer.active.length);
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
const times = (text: string, part: string): number => text.split(part).length - 1;
const folder = (): string => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-window-size-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

async function chat(props: Partial<ChatAppProps> = {}, more: object = {}) {
  const window = new Window(110, 34);
  const keys = new Keys();
  let handlers: TuiEventHandlers | undefined;
  const controller = createScriptedController(more);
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
      {...props}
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
  // The question about the folder comes before the chat begins.
  if (props.trustCeremony === undefined) {
    await vi.waitFor(() => expect(handlers).toBeDefined());
    handlers!.onMessage({ id: "u1", role: "user", text: "question one" });
    handlers!.onMessage({ id: "a1", role: "assistant", text: "answer one" });
    await vi.waitFor(() => expect(window.screen()).toContain("answer one"), { timeout: 8_000 });
  }
  const command = async (line: string) => {
    await vi.waitFor(() => expect(window.screen()).toContain("Ask anything"), { timeout: 8_000 });
    keys.press(line);
    await vi.waitFor(() => expect(window.screen()).toContain(line), { timeout: 8_000 });
    await pause(150);
    keys.press("\u001b");
    await pause(150);
    keys.press("\r");
  };
  return { window, keys, handlers: handlers!, command };
}

/** `head` and `end` stand once in the card at its full size, and `end` also in a small window. */
interface Card {
  readonly head: string;
  readonly end: string | RegExp;
  readonly open: () => Promise<Window>;
}
const CARDS: Readonly<Record<string, Card>> = {
  "the sign-in card": {
    head: "How do you want to go on?",
    end: "Not now",
    open: async () => {
      const { window, handlers } = await chat();
      const paid = "each request charged to the key in";
      handlers.onAccessQuestion?.({
        vendor: "anthropic",
        waits: 1,
        choices: [
          { kind: "sign-in", label: "Sign in to Claude again", account: true },
          {
            kind: "go-on",
            label: `Go on with OpenAI (gpt-6.2-sol), ${paid} OPENAI_API_KEY`,
            vendor: "openai",
            model: "gpt-6.2-sol",
          },
          {
            kind: "go-on",
            label: `Go on with Groq (openai/gpt-oss-120b), ${paid} GROQ_API_KEY`,
            vendor: "groq",
            model: "openai/gpt-oss-120b",
          },
          { kind: "not-now", label: "Not now" },
        ],
      });
      return window;
    },
  },
  "the approval card": {
    head: "Omega wants to change notes.md",
    // The marked line. Where the window has no room for the change, it shows the rest in the place of the yes.
    end: /❯ (?:Yes|Show the rest first, \d+ more)/u,
    open: async () => {
      const { window, handlers } = await chat();
      handlers.onStatus({ busy: true, statusLabel: "working" });
      handlers.onApproval({
        id: "edit-1",
        command: "edit notes.md",
        risk: "high",
        factor: "file_edit",
        kind: "file_edit",
        detail:
          "@@ -1,5 +1,5 @@\n # Notes\n \n project: demo\n-status: draft\n+status: ready for review\n owner: team",
        allowedDecisions: ["deny", "once"],
        workspaceContained: true,
        fromLocalGate: true,
      });
      return window;
    },
  },
  "the folder question": {
    head: "Do you trust the folder",
    end: "Esc back",
    open: async () => {
      const root = folder();
      const project = path.join(root, "shop");
      mkdirSync(project);
      const { window } = await chat({
        trustCeremony: buildTrustCeremony({ workspaceRoot: project, homeDir: "/home/dev" }),
        workspaceRoot: project,
        env: { OMEGA_HOME: path.join(root, "home") } as NodeJS.ProcessEnv,
      });
      return window;
    },
  },
  "the question of /undo": {
    head: "Take back 3 files",
    end: "install did stays",
    open: async () => {
      const plan = {
        question: "Take back 3 files of your last message: 2 changed, 1 new?",
        notes: ["what npm install did stays"],
        asks: true,
        takes: true,
        anyway: undefined,
      };
      const { window, command } = await chat({}, { undoPlan: () => plan, undoEdits: () => {} });
      await command("/undo");
      return window;
    },
  },
  "the question of /logout": {
    head: "Remove the key?",
    end: "Esc: no",
    open: async () => {
      const root = folder();
      const secret = new RedactedSecret("placeholder-value");
      await new OmegaConnectStore({ dir: root }).setCredential({
        vendor: "groq",
        authMode: "apiKey",
        secret,
      });
      const { window, command } = await chat({
        env: { HOME: root, OMEGA_HOME: root } as NodeJS.ProcessEnv,
      });
      await command("/logout groq");
      return window;
    },
  },
};

describe.each(Object.entries(CARDS))("%s", (_name, { head, end, open }) => {
  it.each([
    [
      "lower",
      [
        [110, 14],
        [110, 9],
        [110, 34],
      ],
    ],
    [
      "narrower",
      [
        [70, 34],
        [44, 34],
        [110, 34],
      ],
    ],
    [
      "both",
      [
        [44, 12],
        [110, 34],
      ],
    ],
  ] as const)(
    "stands whole again after the window got %s, and nothing from before is gone",
    async (_how, sizes) => {
      const window = await open();
      await vi.waitFor(() => expect(window.screen()).toContain(head), { timeout: 8_000 });
      await pause(400);
      const said = ["question one", "answer one"].filter((part) => window.screen().includes(part));
      const rowsOf = (screen: string): readonly string[] => {
        const rows = screen
          .replace(/\d+s\b/gu, "")
          .replace(/ +/gu, " ")
          .split("\n");
        return rows.slice(rows.findIndex((row) => row.includes(head)));
      };
      const card = rowsOf(window.screen());
      for (const [columns, rows] of sizes) {
        window.resize(columns, rows);
        await pause(400);
        const screen = window.screen();
        expect(screen, `at ${columns}x${rows}`).toMatch(end);
        expect(times(screen, head), `${head} at ${columns}x${rows}:\n${screen}`).toBeLessThan(2);
        for (const part of said) expect(times(window.everything(), part)).toBe(1);
      }
      const all = window.everything();
      for (let line = 1; line <= OLDER; line += 1)
        expect(times(all, `older line ${line}.`)).toBe(1);
      expect(times(window.screen(), head)).toBe(1);
      expect(rowsOf(window.screen()).join("\n").trim()).toBe(card.join("\n").trim());
      expect(window.written).not.toContain("\u001b[3J");
    },
    30_000,
  );
});

it("leaves at most one more old top above the window while it is being drawn narrower", async () => {
  const { head, end, open } = CARDS["the approval card"]!;
  const window = await open();
  await vi.waitFor(() => expect(window.screen()).toContain(head), { timeout: 8_000 });
  window.resize(110, 16);
  await pause(400);
  const before = times(window.everything(), head);
  // The terminal folds each picture on the way higher than the window, and its top goes where nobody can take it back.
  for (let columns = 100; columns >= 40; columns -= 5) {
    window.resize(columns, 16);
    await pause(60);
  }
  await pause(400);
  expect(window.screen()).toMatch(end);
  expect(times(window.everything(), head)).toBeLessThan(before + 2);
  for (let line = 1; line <= OLDER; line += 1)
    expect(times(window.everything(), `older line ${line}.`)).toBe(1);
}, 30_000);

it("a question that has room before and after is answered with the first key, also when the window became smaller as soon as it came", async () => {
  const answers: string[] = [];
  const { window, keys, handlers } = await chat(
    {},
    { resolveApproval: (id: string, decision: string) => answers.push(`${id}: ${decision}`) },
  );
  window.resize(110, 36);
  await pause(300);
  handlers.onApproval({
    id: "steps",
    command: Array.from({ length: 8 }, (_, row) => `echo step ${row + 1} of the work`).join("\n"),
    risk: "medium",
    factor: "shell",
    allowedDecisions: ["deny", "once"],
    fromLocalGate: true,
  });
  await vi.waitFor(() => expect(window.screen()).toContain("step 8 of the work"), {
    timeout: 8_000,
    interval: 5,
  });
  window.resize(110, 16);
  await pause(900);
  expect(window.screen()).toContain("step 8 of the work");
  expect(window.screen()).not.toContain("Show the");
  keys.press("1");
  await pause(900);
  expect(answers).toEqual(["steps: once"]);
}, 30_000);

describe("a yes right after the window changed its size", () => {
  /** The first line below the opened text while some of it was never on the terminal. No yes stands there. */
  const LINES_LEFT = /Show the next (?:\d+ lines|line), \d+ (?:is|are)\s+left/u;
  /** Longer than the choices have to stand there after they came in the place of that line. */
  const QUIET_MS = 3_300;
  /** A new file whose nine lines need more rows than the window has, and what a yes for it found on the terminal. */
  async function newFile() {
    const answers: string[] = [];
    const { window, keys, handlers } = await chat(
      {},
      {
        resolveApproval: (id: string, decision: string) => {
          answers.push(
            `${decision}: ${window.written.includes(`${id} line 9`) ? "read" : "UNREAD"}`,
          );
        },
      },
    );
    window.resize(110, 12);
    await pause(300);
    const ask = async (id: string) => {
      handlers.onApproval({
        id,
        command: `write ${id}.txt`,
        risk: "medium",
        factor: "file_edit",
        kind: "file_edit",
        detail: `@@ -0,0 +1,9 @@\n${Array.from({ length: 9 }, (_, row) => `+${id} line ${row + 1}`).join("\n")}`,
        allowedDecisions: ["deny", "once"],
        workspaceContained: true,
        fromLocalGate: true,
      });
      await vi.waitFor(() => expect(window.screen()).toContain(`${id}.txt`), { timeout: 8_000 });
      await pause(900);
      expect(window.screen()).not.toContain(`${id} line 9`);
      keys.press("1");
      await pause(900);
      expect(answers, "the window is too low for the whole file").toEqual([]);
      expect(window.screen()).toMatch(LINES_LEFT); // the first key opened the whole text
      window.written = "";
    };
    return { window, keys, answers, ask };
  }

  it.each([0, 4, 12, 24, 60, 200])(
    "finds every line on the terminal, %i ms later",
    async (ms) => {
      const { window, keys, answers, ask } = await newFile();
      await ask("notes");
      window.resize(58, 30);
      if (ms > 0) await pause(ms);
      keys.press("1");
      keys.press("\r"); // at once, without the moment in which "1" could still be the start of a sentence
      await pause(500);
      expect(answers.filter((answer) => answer.endsWith("UNREAD"))).toEqual([]);
      // The larger window brought the last lines and with them the choices, and the keys above came too early for these. After
      // a quiet moment a yes counts, with every line drawn.
      for (let press = 0; press < 3 && answers.length === 0; press += 1) {
        await pause(QUIET_MS);
        keys.press("1");
        await pause(900);
      }
      expect(answers).toEqual(["once: read"]);
    },
    30_000,
  );

  it("does not count lines that were laid out while it changed and never drawn", async () => {
    const { window, keys, answers, ask } = await newFile();
    await ask("draft");
    window.resize(110, 30);
    await pause(5);
    window.resize(110, 12);
    await pause(400);
    expect(window.written).not.toContain("draft line 9");
    keys.press("1");
    await pause(900);
    expect(answers).toEqual([]);
    expect(window.screen()).toMatch(LINES_LEFT);
    // Also a key that comes late enough to count only shows the lines that are left.
    await pause(QUIET_MS);
    expect(window.screen()).toMatch(LINES_LEFT);
    keys.press("1");
    await pause(900);
    expect(answers).toEqual([]);
  }, 30_000);
});
