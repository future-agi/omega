import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createMockTuiController } from "./mock-controller.js";
import type { RunningProcess } from "../process-registry.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Down from the message opens one plain list: what runs, the steps, what Omega may do, the context. Four keys are enough. */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

afterEach(cleanup);

const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ESC = "\u001b";
const ENTER = "\r";

const STATUS: TuiStatus = {
  model: "claude-opus-5-6",
  workspacePath: "/work/shop",
  branch: "main",
  mode: "default",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  contextUsed: 76_000,
  contextMax: 200_000,
  contextSegments: {
    system: 9_000,
    pins: 0,
    history: 49_000,
    toolSchemas: 18_000,
    estimated: false,
  },
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const started = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

async function open(processes: RunningProcess[]) {
  let handlers: TuiEventHandlers | undefined;
  const slash: string[] = [];
  const answers: string[] = [];
  const sent: string[] = [];
  const killed: string[] = [];
  const controller: ChatTuiController = {
    ...createMockTuiController({ schedule: () => {} }),
    start(h) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false, bgTasks: 1 });
    },
    listProcesses: () => processes,
    killProcess: async (id) => {
      killed.push(id);
      processes.splice(0, processes.length, ...processes.filter((one) => one.id !== id));
      return { ok: true, note: `stopped ${id}` };
    },
    submit: (text) => {
      sent.push(text);
    },
    resolveApproval: (_id, decision) => {
      answers.push(String(decision));
    },
    dispatchSlash: (line) => {
      slash.push(line);
    },
  };
  const view = render(
    <Box width={100}>
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={40} env={{}} />
    </Box>,
  );
  const screen = (): string =>
    // eslint-disable-next-line no-control-regex
    (view.lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
  const press = async (...keys: string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  };
  await vi.waitFor(() => expect(screen()).toContain("62% context left"));
  return { screen, press, slash, killed, answers, sent, handlers: () => handlers! };
}

const server = (): RunningProcess => ({
  id: "job_1",
  kind: "shell",
  label: "npm run dev",
  status: "running",
  startedAt: started(12),
});

describe("Down from the message", () => {
  it("opens the list, with the first thing marked and the two rows below it", async () => {
    const { screen, press } = await open([server()]);
    await press(DOWN);
    await vi.waitFor(() =>
      expect(screen()).toMatch(
        /Running now\n {2}❯ npm run dev · 12m\n {4}All steps of this chat\n {4}Files of this chat\n {4}What Omega may do: asks first\n {4}62% context left\n\s*\n {2}Enter chooses · Esc back/u,
      ),
    );
    expect(screen()).toMatch(
      /asks first · npm run dev, 12m · 62% context left\n {2}shop, main · Opus 5\.6/u,
    );
  });

  it("stops the server with Enter on it and Enter on the line that says so", async () => {
    const { screen, press, killed } = await open([server()]);
    await press(DOWN, ENTER);
    await vi.waitFor(() =>
      expect(screen()).toMatch(/npm run dev · 12m\n {2}❯ Let it run\n {4}Stop it/u),
    );
    await press(DOWN, ENTER);
    await vi.waitFor(() => expect(killed).toEqual(["job_1"]));
    await vi.waitFor(() => expect(screen()).toContain("What should we do?"));
    // The row knows at once that it is over.
    await vi.waitFor(() => expect(screen()).not.toMatch(/npm run dev, 12m/u), { timeout: 700 });
  });

  it("does not stop it with Down, Enter, Enter: Enter held a moment longer changes nothing", async () => {
    const { screen, press, killed } = await open([server()]);
    await press(DOWN, ENTER, ENTER, ENTER, ENTER);
    await vi.waitFor(() => expect(screen()).toContain("❯"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(killed).toEqual([]);
  });

  it("gives way to a question, and an Enter meant for the list is no answer to it", async () => {
    const { screen, press, handlers, answers } = await open([server()]);
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toContain("Running now"));
    handlers().onApproval({ id: "a-1", command: "npm install", risk: "high" });
    await press(ENTER);
    await vi.waitFor(() => expect(screen()).toContain("npm install"));
    expect(answers).toEqual([]);
    expect(screen()).toMatch(/asks first · npm run dev, 12m · 62% context left/u);
  });

  it("comes back to the message with Esc or Up, and the message is as it was", async () => {
    const { screen, press } = await open([server()]);
    await press(..."fix the login");
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toContain("Running now"));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toMatch(/^❯ fix the login/mu));
    expect(screen()).not.toContain("Running now");
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toContain("Running now"));
    await press(DOWN, UP, UP);
    await vi.waitFor(() => expect(screen()).toMatch(/^❯ fix the login/mu));
  });

  it("gives what is typed to the message", async () => {
    const { screen, press } = await open([server()]);
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toContain("Running now"));
    await press("h", "i");
    await vi.waitFor(() => expect(screen()).toMatch(/^❯ hi/mu));
  });

  const START = "\u001b[200~";
  const END = "\u001b[201~";
  it.each<[how: string, before: string[], paste: string[], box: RegExp]>([
    ["one row", [DOWN], [`${START}second words${END}`], /❯ second words/u],
    [
      "behind what stands in the box",
      [..."fix ", DOWN],
      [`${START}second words${END}`],
      /❯ fix second words/u,
    ],
    ["in pieces", [DOWN], [START, "second", " words", END], /❯ second words/u],
    ["three rows", [DOWN], [`${START}one\rtwo\r\n\tthree${END}`], /❯ one[\s│]+two[\s│]+three/u],
    ["200 rows", [DOWN], [`${START}${"a row\r".repeat(200)}${END}`], /\[pasted 20\d lines/u],
    ["without marks", [DOWN], ["one\rtwo\rthree"], /❯ one[\s│]+two[\s│]+three/u],
    [
      "with a line end, while the mark is on Stop it",
      [DOWN, ENTER, DOWN],
      [`${START}one\r${END}`],
      /❯ one/u,
    ],
    ["after Esc", [DOWN, ESC], [`${START}second words${END}`], /❯ second words/u],
    ["whose end never comes", [DOWN], [`${START}second words`], /❯ second words/u],
  ])("a paste goes to the message as it is: %s", async (_how, before, paste, box) => {
    const { screen, press, sent, killed } = await open([server()]);
    await press(...before);
    for (const piece of paste) await press(piece);
    await vi.waitFor(() => expect(screen()).toMatch(box), { timeout: 3_000 });
    expect(screen()).not.toMatch(/20[01]~|Running now|Stop it/u);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([sent, killed]).toEqual([[], []]);
  });

  it("a paste in pieces goes to the message whole when the job of the page ends in the middle of it", async () => {
    const processes = [server()];
    const { screen, press, sent, handlers } = await open(processes);
    await press(DOWN, ENTER);
    await vi.waitFor(() => expect(screen()).toContain("Let it run"));
    await press(`${START}one\r`, "row 1\r");
    processes.shift();
    handlers().onStatus({ bgTasks: 0 });
    await vi.waitFor(() => expect(screen()).toContain("Nothing runs beside this chat"));
    await press("row 2\r");
    await press(`three${END}`);
    await vi.waitFor(() => expect(screen()).toMatch(/❯ one[\s│]+row 1[\s│]+row 2[\s│]+three/u));
    expect(sent).toEqual([]);
  });

  it("a paste that pauses on a slow line goes to the message whole, and no line end of it sends anything", async () => {
    const { screen, press, sent } = await open([server()]);
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toContain("Running now"));
    await press(`${START}one\r`);
    await new Promise((resolve) => setTimeout(resolve, 700));
    await press("two\r");
    await new Promise((resolve) => setTimeout(resolve, 700));
    await press(`three${END}`);
    await vi.waitFor(() => expect(screen()).toMatch(/❯ one[\s│]+two[\s│]+three/u));
    expect(sent).toEqual([]);
  });

  it("moves in a message of several lines first", async () => {
    const { screen, press } = await open([server()]);
    await press("a", "\n", "b", UP, DOWN);
    expect(screen()).not.toContain("Running now");
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toContain("Running now"));
  });

  it("says that nothing runs, and shows what fills the context with the way to shorten the chat", async () => {
    const { screen, press, slash } = await open([]);
    await press(DOWN);
    await vi.waitFor(() =>
      expect(screen()).toMatch(/Nothing runs beside this chat\n {2}❯ All steps of this chat/u),
    );
    await press(DOWN, DOWN, DOWN, ENTER);
    await vi.waitFor(() =>
      expect(screen()).toMatch(
        /62% context left\n {2}this model holds 200k tokens\n {2}this chat 49k\n {2}what Omega is told 9\.0k\n {2}its tools 18k\n {2}❯ Shorten the chat/u,
      ),
    );
    await press(ENTER);
    await vi.waitFor(() => expect(slash).toEqual(["/compact"]));
  });

  it("goes back exactly one step with Esc: to this list, on the line the person came from", async () => {
    const { screen, press } = await open([server()]);
    await press(DOWN, DOWN, DOWN, DOWN, ENTER);
    await vi.waitFor(() => expect(screen()).toContain("What may Omega do without asking?"));
    await press(ESC);
    await vi.waitFor(() =>
      expect(screen()).toMatch(/Running now\n[^❯]*❯ What Omega may do: asks first/u),
    );
    await press(UP, UP, ENTER);
    await vi.waitFor(() => expect(screen()).not.toContain("Running now"));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toMatch(/Running now\n[^❯]*❯ All steps of this chat/u));
    await press(DOWN, DOWN, DOWN, ENTER);
    await vi.waitFor(() => expect(screen()).toContain("❯ Shorten the chat"));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toMatch(/Running now\n[^❯]*❯ 62% context left/u));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).not.toContain("Running now"));
  });

  it("goes back to the message from a screen that was opened with its own key, also after one was opened from the list", async () => {
    const { screen, press } = await open([server()]);
    await press(DOWN, DOWN, ENTER);
    await vi.waitFor(() => expect(screen()).not.toContain("Running now"));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toContain("❯ All steps of this chat"));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).not.toContain("Running now"));
    const message = screen();
    await press("\u000f");
    await vi.waitFor(() => expect(screen()).not.toBe(message));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toContain("What should we do?"));
    expect(screen()).not.toContain("Running now");
  });

  it("keeps the mark on its line when something above it ends", async () => {
    const processes = [
      server(),
      { ...server(), id: "job_2", label: "npm run watch", startedAt: started(3) },
    ];
    const { screen, press, handlers } = await open(processes);
    await press(DOWN, DOWN);
    await vi.waitFor(() => expect(screen()).toContain("❯ npm run watch · 3m"));
    processes.shift();
    handlers().onStatus({ bgTasks: 2 });
    await vi.waitFor(() => expect(screen()).not.toContain("npm run dev · 12m"));
    expect(screen()).toContain("❯ npm run watch · 3m");
  });
});
