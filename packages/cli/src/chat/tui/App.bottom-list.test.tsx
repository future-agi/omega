import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatMcpReauthNote } from "../mcp-oauth.js";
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
  const signedIn: string[] = [];
  let signIn = { ok: true, note: "Signed in." };
  const controller: ChatTuiController = {
    ...createMockTuiController({ schedule: () => {} }),
    reauthMcp: async (name) => {
      signedIn.push(name);
      return signIn;
    },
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
  const write = (read: string): void => view.stdin.write(read);
  const signInAnswers = (next: typeof signIn): void => void (signIn = next);
  return { screen, press, write, slash, killed, answers, sent, signedIn, signInAnswers, handlers: () => handlers! };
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
        /Running now\n {2}❯ npm run dev · 12m\n {4}All steps of this chat\n {4}Files of this chat\n {4}Model: Opus 5\.6\n {4}What Omega may do: asks first\n {4}62% context left\n\s*\n {2}Enter chooses · Esc back/u,
      ),
    );
    expect(screen()).toMatch(
      /asks first · npm run dev, 12m · 62% context left\n {2}shop, main · Opus 5\.6/u,
    );
  });

  it("begins with the connected tool that wants a new sign-in, and Enter opens the browser", async () => {
    const { screen, press, signedIn, signInAnswers, handlers } = await open([server()]);
    const text = formatMcpReauthNote("jira");
    handlers().onMessage({ id: "mcp-reauth-jira-1", role: "system", text, signInAgain: "jira" });
    await vi.waitFor(() => expect(screen()).toContain("Jira wants you to sign in again. Press Down, then Enter: your browser opens."));
    signInAnswers({ ok: false, note: "The sign-in was not finished." });
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toMatch(/❯ Sign in to jira again\n {4}npm run dev · 12m\n/u));
    await press(ENTER);
    await vi.waitFor(() => expect(screen()).toContain("The sign-in was not finished."));
    expect(screen()).toContain("Your browser opens. Sign in to jira there.");
    signInAnswers({ ok: true, note: "Signed in." });
    await press(DOWN); // it is still there, for another try
    await vi.waitFor(() => expect(screen()).toContain("❯ Sign in to jira again"));
    await press(ENTER);
    await vi.waitFor(() => expect(screen()).toContain("Signed in."));
    expect(signedIn).toEqual(["jira", "jira"]);
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toContain("❯ npm run dev"));
    expect(screen()).not.toContain("Sign in to jira again");
  });

  it("says it when the answer is finished: before that a card can come, and Down and Enter would be its keys", async () => {
    const { screen, press, handlers } = await open([]);
    const says = "Jira wants you to sign in again.";
    handlers().onStatus({ busy: true, statusLabel: "Thinking" });
    handlers().onMessage({ id: "mcp-reauth-jira-1", role: "system", text: formatMcpReauthNote("jira"), signInAgain: "jira" });
    handlers().onMessage({ id: "a-1", role: "system", text: "Something else is said." });
    await vi.waitFor(() => expect(screen()).toContain("Something else is said."));
    expect(screen()).not.toContain(says);
    await press(DOWN); // the list has it at once
    await vi.waitFor(() => expect(screen()).toContain("❯ Sign in to jira again"));
    await press("\u001b");
    handlers().onStatus({ busy: false, statusLabel: "ready" });
    await vi.waitFor(() => expect(screen()).toContain(says));
  });

  it("signs in when the answer is finished, if somebody asks for it before", async () => {
    const { screen, press, signedIn, handlers } = await open([]);
    handlers().onStatus({ busy: true, statusLabel: "Thinking" });
    handlers().onMessage({ id: "mcp-reauth-jira-1", role: "system", text: formatMcpReauthNote("jira"), signInAgain: "jira" });
    await press(DOWN);
    await vi.waitFor(() => expect(screen()).toContain("❯ Sign in to jira again"));
    await press(ENTER);
    await vi.waitFor(() => expect(screen()).toContain("Your browser opens for jira when this answer is finished."));
    expect(signedIn).toEqual([]);
    handlers().onStatus({ busy: false, statusLabel: "ready" });
    await vi.waitFor(() => expect(signedIn).toEqual(["jira"]));
    expect(screen()).not.toContain("wants you to sign in again");
  });

  it("is named in the row while the message is empty, and no longer once the person has opened it three times", async () => {
    const { screen, press } = await open([server()]);
    const named = /asks first · npm run dev, 12m · 62% context left · Down: more\n/u;
    expect(screen()).toMatch(named);
    await press("a");
    await vi.waitFor(() => expect(screen()).not.toContain("Down: more"));
    await press("\u007f");
    await vi.waitFor(() => expect(screen()).toMatch(named));
    for (const time of [1, 2, 3]) {
      await press(DOWN);
      await vi.waitFor(() => expect(screen()).toContain("Running now"));
      expect(screen()).not.toContain("Down: more");
      await press(ESC);
      await vi.waitFor(() => expect(screen()).not.toContain("Running now"));
      if (time < 3) await vi.waitFor(() => expect(screen()).toMatch(named));
    }
    expect(screen()).toMatch(/62% context left\n/u);
  });

  it("is not named while older messages are searched, where Down goes to the next one", async () => {
    const { screen, press, sent } = await open([]);
    await press("an old message", ENTER);
    await vi.waitFor(() => expect(sent).toEqual(["an old message"]));
    await vi.waitFor(() => expect(screen()).toContain("Down: more"));
    await press("\u0012");
    await vi.waitFor(() => expect(screen()).not.toContain("Down: more"));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toContain("Down: more"));
  });

  it("opens the list of models on its line, and Esc comes back to that line", async () => {
    const { screen, press } = await open([]);
    await press(DOWN, DOWN, DOWN);
    await vi.waitFor(() => expect(screen()).toContain("❯ Model: Opus 5.6"));
    const list = screen();
    await press(ENTER);
    await vi.waitFor(() => expect(screen()).not.toContain("Nothing runs beside this chat"));
    await vi.waitFor(() => expect(screen()).toMatch(/model/iu));
    expect(screen()).not.toBe(list);
    await press(ESC);
    await vi.waitFor(() =>
      expect(screen()).toMatch(/Nothing runs beside this chat\n[^❯]*❯ Model: Opus 5\.6/u),
    );
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toContain("What should we do?"));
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
    await vi.waitFor(() => expect(screen()).toMatch(box), { timeout: 8_000 });
    expect(screen()).not.toMatch(/20[01]~|Running now|Stop it/u);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([sent, killed]).toEqual([[], []]);
  }, 20_000);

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

  it.each<[page: string, way: string | RegExp, shows: RegExp]>([
    ["What Omega may do, under Down", /❯ What Omega may do/u, /What may Omega do/u],
    ["/permissions", "/permissions", /What may Omega do/u],
    ["/ps", "/ps", /running work/u],
    ["All steps, under Down", /❯ All steps of this chat/u, /steps/u],
    ["the context, under Down", /❯ 62% context left/u, /this model holds/u],
    ["/theme", "/theme", /Colours/u],
  ])("a paste into a page without a field is kept for the message: %s", async (_page, way, shows) => {
    const { screen, press, sent, killed } = await open([server()]);
    if (typeof way === "string") await press(way);
    else for (let line = 0; line < 9 && !way.test(screen()); line += 1) await press(DOWN);
    await press(ENTER);
    await vi.waitFor(() => expect(screen()).toMatch(shows));
    await press(START, "kkk one\r", `two${END}`);
    await vi.waitFor(() => expect(screen()).toMatch(/kkk one[\s│]+two/u));
    for (let i = 0; i < 4 && !/^❯ kkk one/mu.test(screen()); i += 1) await press(ESC);
    await vi.waitFor(() => expect(screen()).toMatch(/^❯ kkk one[\s│]+two/mu));
    expect([sent, killed]).toEqual([[], []]);
  });

  it("says that a paste is still coming in, and Esc takes what is there", async () => {
    const { screen, press, sent } = await open([]);
    await press(`${START}one\r`, "two");
    await vi.waitFor(() => expect(screen()).toContain("Your paste is still coming in · Esc takes what is there"));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toMatch(/^❯ one[\s│]+two/mu));
    expect(screen()).not.toContain("still coming in");
    await press("three\rfour", END); // the rest is text too, and the late mark is nothing
    await vi.waitFor(() => expect(screen()).toMatch(/^❯ one[\s│]+twothree[\s│]+four/mu));
    expect(sent).toEqual([]);
  });

  const CTRL_C = "\u0003";
  /** Each piece is a read of its own; a number waits so many milliseconds before the next one. */
  it.each<[string, readonly (string | number)[]]>([
    ["by hand in an open paste", [`${START}one\rtwo`, 900, CTRL_C, 400, "n", 60, "e", 60, "w", 60]],
    ["behind a word in the box", ["fix ", 60, `${START}one\rtwo`, 900, CTRL_C, 400, "new", 60]],
    ["in one read with the rest and the end", [`${START}one\r`, 900, `two${END}${CTRL_C}`, 400, "new", 60]],
    ["and the new text 5 ms behind it", [`${START}one\rtwo`, 900, CTRL_C, 5, "new", 5]],
    ["and the new text 40 ms behind it", [`${START}abc`, 900, CTRL_C, 40, "new", 40]],
    ["5 ms behind the end", [`${START}one\rtwo${END}`, 5, CTRL_C, 5, "new", 5]],
    ["in one read with a whole paste", [`${START}one\rtwo${END}${CTRL_C}`, 400, "new", 60]],
    ["behind typed text, all in one read", [`old text${CTRL_C}`, 5, "new", 60]],
  ])("Ctrl-C clears the box for good, and what it cleared does not come back: %s", async (_how, reads) => {
    const { screen, write, sent } = await open([]);
    for (const read of reads) {
      if (typeof read === "number") await new Promise((resolve) => setTimeout(resolve, read));
      else write(read);
    }
    write(ENTER);
    await vi.waitFor(() => expect(sent).toEqual(["new"]));
    expect(screen()).toContain("Cleared. Up brings it back.");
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
    await press(DOWN, DOWN, DOWN, DOWN, ENTER);
    await vi.waitFor(() =>
      expect(screen()).toMatch(
        /62% context left\n {2}this model holds 200k tokens\n {2}this chat about 49k tokens\n {2}what Omega is told about 9\.0k tokens\n {2}its tools about 18k tokens\n {2}❯ Leave it as it is\n {4}Shorten the chat/u,
      ),
    );
    // One Enter too many goes back.
    await press(ENTER);
    await vi.waitFor(() => expect(screen()).toMatch(/❯ 62% context left/u));
    expect(slash).toEqual([]);
    await press(ENTER, DOWN, ENTER);
    await vi.waitFor(() => expect(slash).toEqual(["/compact"]));
  });

  it("goes back exactly one step with Esc: to this list, on the line the person came from", async () => {
    const { screen, press } = await open([server()]);
    await press(DOWN, DOWN, DOWN, DOWN, DOWN, ENTER);
    await vi.waitFor(() => expect(screen()).toContain("What may Omega do without asking?"));
    await press(ESC);
    await vi.waitFor(() =>
      expect(screen()).toMatch(/Running now\n[^❯]*❯ What Omega may do: asks first/u),
    );
    await press(UP, UP, UP, ENTER);
    await vi.waitFor(() => expect(screen()).not.toContain("Running now"));
    await press(ESC);
    await vi.waitFor(() => expect(screen()).toMatch(/Running now\n[^❯]*❯ All steps of this chat/u));
    await press(DOWN, DOWN, DOWN, DOWN, ENTER);
    await vi.waitFor(() => expect(screen()).toContain("❯ Leave it as it is"));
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

  it("counts on in the list and in the question, as the row below does", async () => {
    const { screen, press } = await open([{ ...server(), startedAt: new Date(Date.now() - 5_000).toISOString() }]);
    const both = (): readonly (string | undefined)[] => [
      /npm run dev · (\d+)s/u.exec(screen())?.[1],
      /npm run dev, (\d+)s/u.exec(screen())?.[1],
    ];
    for (const keys of [[DOWN], [ENTER]]) {
      await press(...keys);
      await vi.waitFor(() => expect(both()[0]).toBeDefined());
      const from = Number(both()[0]);
      await vi.waitFor(() => expect(Number(both()[0])).toBeGreaterThan(from + 1), { timeout: 5_000 });
      await vi.waitFor(() => expect(both()[0]).toBe(both()[1]));
    }
  }, 20_000);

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
