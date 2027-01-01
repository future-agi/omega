import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { MOUSE_DISABLE, MOUSE_ENABLE } from "./mouse.js";
import { foldSocietyTree } from "../../society/fold-tree.js";
import type { SocietyEvent } from "../../society/contract.js";
import { TeamBoards } from "./team-boards.js";
import type { ChatWorkflowTurnReceipt } from "../workflow-turn-receipt.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "fixture",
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
/** What the turn of a team leaves: a tool of one agent did not work. */
const RECEIPT = {
  routeMode: "organism",
  source: "classifier",
  execution: {
    modelTurn: true,
    taskTree: { expected: false, toolCalled: false },
    memberTools: [
      { family: "society", toolName: "file_read", resultId: "m1-read", ok: true, memberId: "m1" },
      { family: "society", toolName: "file_search", resultId: "m1-search", ok: false, memberId: "m1" },
    ],
  },
} as unknown as ChatWorkflowTurnReceipt;
const CTRL_A = "\u0001";
const CTRL_O = "\u000f";
const CTRL_C = "\u0003";
const ESC = "\u001b";

async function chat(messages: readonly TuiMessage[] = [], more: object = {}) {
  let handlers!: TuiEventHandlers;
  const submitted: string[] = [];
  const decisions: string[] = [];
  const interrupt = vi.fn();
  const controller = {
    start(h: TuiEventHandlers) {
      handlers = h;
      h.onStatus(STATUS);
    },
    submit(text: string) {
      submitted.push(text);
    },
    interrupt,
    resolveApproval(id: string, decision: string) {
      decisions.push(`${id} ${decision}`);
    },
    stop() {},
    ...more,
  } as unknown as ChatTuiController;
  const { lastFrame, frames, stdin } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={100} />,
  );
  await vi.waitFor(() => expect(handlers).toBeDefined());
  if (messages.length > 0) handlers.onTranscriptLoad?.(messages);
  const frame = (): string => lastFrame() ?? "";
  const type = async (text: string): Promise<void> => {
    for (const letter of text) {
      stdin.write(letter);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    stdin.write("\r");
  };
  let sequence = 0;
  let runId = "run";
  const event = (kind: string, memberId: string, data: object): void =>
    handlers.onSocietyBoardEvent?.({
      protocol: "omega-society-tree-event/v0",
      runId,
      sequence: sequence++,
      timestamp: new Date().toISOString(),
      kind,
      nodeId: "root",
      metadata: { memberId, subtaskId: memberId, ...data },
    });
  /** The person's message starts a team of two, and one of them ends. */
  const work = async (run = runId): Promise<void> => {
    runId = run;
    await type("look at the shop");
    await vi.waitFor(() => expect(submitted).toEqual(["look at the shop"]));
    handlers.onStatus({ busy: true, statusLabel: "working" });
    event("agent.task.delegated", "candidate-0-login-reader", { objective: "Read src/login.ts" });
    event("agent.task.delegated", "candidate-1-mail-reader", { objective: "Read src/mail.ts" });
    event("agent.task.completed", "candidate-1-mail-reader", {
      ok: true,
      summary: "The address is never checked.",
    });
  };
  const ask = (id: string, more: object = {}): void =>
    handlers.onApproval({
      id,
      command: "npm run probe",
      risk: "high",
      origin: "foreground",
      ...more,
    } as Parameters<TuiEventHandlers["onApproval"]>[0]);
  const end = (): void => {
    handlers.onMessage({ id: "a-final-0", role: "assistant", text: "Two things are missing." });
    handlers.onStatus({ busy: false, statusLabel: "ready" });
  };
  return { handlers, stdin, frame, frames, type, work, ask, end, submitted, decisions, interrupt };
}

describe("finding the team", () => {
  it("/team says in two lines what a team is when there is none, and sends and starts nothing", async () => {
    const { type, frame, submitted } = await chat();
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("No team in this chat yet."));
    expect(frame()).toMatch(/use\s+a\s+team\s+to\s+look\s+for\s+mistakes\s+in\s+src,\s+one\s+agent\s+for\s+each\s+file/u);
    expect(frame()).not.toContain("Esc back");
    expect(submitted).toEqual([]);
  });

  it("one row names the team and the door; /team opens the board, Esc closes it, and it opens again when all is done", async () => {
    const { work, type, frame, stdin, end, submitted, interrupt } = await chat();
    await work();
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    expect(frame()).toContain("look at the shop");
    expect(frame()).toMatch(/Login reader +working/u);
    expect(frame()).toMatch(/Mail reader +done/u);
    expect(frame()).toContain("1 working · 1 of 2 done");
    expect(frame()).toContain("Esc back to the chat");
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    expect(interrupt).not.toHaveBeenCalled();
    end();
    await vi.waitFor(() =>
      expect(frame()).toContain("1 swarm ended · 1 stopped"),
    );
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("1 stopped · 1 of 2 done"));
    expect(submitted).toEqual(["look at the shop"]);
  });

  it("the summary of a team that is done does not come back with the next message", async () => {
    const { work, type, frame, end, handlers, submitted } = await chat();
    await work();
    handlers.onStatus({ workflowReceipt: RECEIPT });
    end();
    await vi.waitFor(() => expect(frame()).toContain("1 swarm ended"));
    expect(frame()).not.toContain("agent tool run");
    await type("and what now?");
    await vi.waitFor(() => expect(submitted).toHaveLength(2));
    // The message is sent, and nothing runs yet.
    await vi.waitFor(() => expect(frame()).not.toContain("1 swarm ended"));
    expect(frame()).toContain("and what now?");
    expect(frame()).not.toContain("agent tool run");
    expect(frame()).not.toContain("/verbose for the full report");
  });

  it("opened again it follows the newest message, says what is new, and after the end begins with what came out", async () => {
    const { work, type, frame, stdin, handlers, end } = await chat();
    await work();
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    // Nobody has told another one anything yet.
    expect(frame()).not.toContain("What they told each other");
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    handlers.onTeamWatch?.({
      kind: "ask",
      at: Date.now(),
      of: {
        teamId: "root",
        memberId: "candidate-0-login-reader",
        partId: "candidate-0-login-reader",
        task: "",
      },
      id: "q1",
      to: "candidate-1-mail-reader",
      question: "Is the address checked?",
      context: "",
    });
    await type("/team");
    await vi.waitFor(() => expect(frame()).toMatch(/What they told each other +Login reader to Mail reader: Is the address checked\?/u));
    // From the first row up are the last ones: how to stop it, and what they said.
    for (const key of ["\u001b[A", "\u001b[A", "\r"]) {
      stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await vi.waitFor(() => expect(frame()).toContain("new since you last looked"));
    expect(frame()).toContain("Is the address checked?");
    expect(frame()).toContain("Esc back to shop");
    // One Esc leads to the page, the next one to the chat.
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toMatch(/❯ What they told each other/u));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    end();
    await vi.waitFor(() => expect(frame()).toContain("1 swarm ended"));
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("1 of 2 done"));
  });

  it("Ctrl+O is the key of the message: its team while it works and afterwards, the steps once another message is sent", async () => {
    const { work, end, type, frame, stdin, handlers } = await chat();
    stdin.write(CTRL_O);
    await vi.waitFor(() => expect(frame()).toContain("All steps"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("All steps"));
    await work();
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    // One row for the team, none beside the rows above the input.
    expect(frame().match(/Waiting for the agents/gu)).toHaveLength(1);
    stdin.write(CTRL_O);
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    stdin.write(CTRL_O);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    end();
    await vi.waitFor(() => expect(frame()).toContain("1 swarm ended"));
    stdin.write(CTRL_O);
    await vi.waitFor(() => expect(frame()).toContain("1 stopped · 1 of 2 done"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    // From the steps Tab leads to the team.
    await type("/steps");
    await vi.waitFor(() => expect(frame()).toContain("Tab team"));
    stdin.write("\t");
    await vi.waitFor(() => expect(frame()).toContain("1 stopped · 1 of 2 done"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    await type("thanks");
    handlers.onStatus({ busy: true, statusLabel: "working" });
    await vi.waitFor(() => expect(frame()).not.toContain("1 swarm ended"));
    stdin.write(CTRL_O);
    await vi.waitFor(() => expect(frame()).toContain("All steps"));
  });

  it("background helpers stay in sight when the message is stopped, although the rows above the input stand there", async () => {
    const { handlers, type, frame, submitted } = await chat();
    await type("please use five agents");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    handlers.onStatus({ busy: true, statusLabel: "working" });
    const lane = { at: Date.now(), role: "Researcher", by: "omega" } as const;
    for (const [id, task] of [
      ["bg-1", "Look at the Dell XPS"],
      ["bg-2", "Look at the MacBook Air"],
    ] as const) {
      handlers.onTeamWatch?.({ kind: "lane", ...lane, id, task });
      handlers.onTeamWatch?.({ kind: "lane-turn", at: Date.now(), id });
    }
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    handlers.onMessage({ id: "interrupt-1", role: "system", text: "Stopped." });
    handlers.onStatus({ busy: false, statusLabel: "ready" });
    await vi.waitFor(() => expect(frame()).toContain("/continue goes on"));
    expect(frame()).toMatch(/2 agents working/u);
  });

  it("the row counts the background helpers, so the row at the bottom counts it once", async () => {
    const startedAt = new Date().toISOString();
    const row = (kind: string, id: string, label: string) => ({
      kind,
      id,
      label,
      status: "running",
      startedAt,
    });
    const listProcesses = () => [
      row("background-task", "bg-1", "Look at the Dell XPS"),
      row("background-task", "bg-9", "a task of no board"),
      row("shell", "sh-1", "npm run build"),
    ];
    const { handlers, type, frame, submitted, end } = await chat([], { listProcesses });
    await type("compare the laptops");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    handlers.onStatus({ busy: true, statusLabel: "working", bgTasks: 2 });
    const task = "Look at the Dell XPS";
    handlers.onTeamWatch?.({
      kind: "lane",
      at: Date.now(),
      id: "bg-1",
      role: "Researcher",
      task,
      by: "omega",
    });
    end();
    handlers.onStatus({ bgTasks: 2 });
    await vi.waitFor(() => expect(frame()).toMatch(/1 agent waiting · 2 more running/u), {
      timeout: 5_000,
    });
    expect(frame()).not.toMatch(/Look at the Dell XPS \d+s/u);
  }, 15_000);

  it("the row about the last team goes with the next message", async () => {
    const { work, frame, end, type } = await chat();
    await work();
    end();
    await vi.waitFor(() => expect(frame()).toContain("1 swarm ended"));
    await type("thanks");
    await vi.waitFor(() => expect(frame()).not.toContain("1 swarm ended"));
  });

  it("/team opens the team that the row names, also when background tasks end after a later team", async () => {
    const { handlers, type, frame, submitted } = await chat();
    const send = async (words: string): Promise<void> => {
      await type(words);
      await vi.waitFor(() => expect(submitted.at(-1)).toBe(words));
      handlers.onStatus({ busy: true, statusLabel: "working" });
    };
    const lane = (id: string, task: string): void =>
      handlers.onTeamWatch?.({
        kind: "lane",
        at: Date.now(),
        id,
        role: "Researcher",
        task,
        by: "omega",
      });
    await send("compare two laptops");
    lane("bg-1", "Look at the Dell XPS");
    lane("bg-2", "Look at the MacBook Air");
    handlers.onMessage({ id: "a-final-0", role: "assistant", text: "Two of them look now." });
    handlers.onStatus({ busy: false, statusLabel: "ready" });
    await vi.waitFor(() => expect(frame()).toContain("2 agents waiting"));
    await send("make me a small city game");
    handlers.onSocietyBoardEvent?.({
      protocol: "omega-society-tree-event/v0",
      runId: "later",
      sequence: 0,
      timestamp: new Date().toISOString(),
      kind: "agent.task.delegated",
      nodeId: "root",
      metadata: { memberId: "candidate-0-map-maker", objective: "Write src/city.js" },
    });
    handlers.onMessage({ id: "interrupt-1", role: "system", text: "Stopped." });
    handlers.onStatus({ busy: false, statusLabel: "ready" });
    for (const id of ["bg-1", "bg-2"])
      handlers.onTeamWatch?.({ kind: "lane-end", at: Date.now(), id, how: "done", text: "Good." });
    await vi.waitFor(() => expect(frame()).toMatch(/ ended/u));
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    expect(frame()).toMatch(/Dell XPS +done +Good\.[\s\S]*MacBook Air +done +Good\./u);
  });

  it("is there again in the chat of yesterday, and only in that chat", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-team-"));
    try {
      const place = (id: string) => ({
        currentSessionId: () => id,
        teamLog: {
          directory: () => path.join(root, "tool-output", id),
          mask: (line: string) => line,
        },
      });
      const first = await chat([], place("chat-a"));
      await first.work();
      first.end();
      await vi.waitFor(() => expect(first.frame()).toContain("1 swarm ended"));
      cleanup();
      const again = await chat([], place("chat-a"));
      await again.type("/team");
      await vi.waitFor(() => expect(again.frame()).toContain("Esc back"));
      expect(again.frame()).toContain("1 stopped · 1 of 2 done");
      expect(again.frame()).not.toContain("Everything in this chat");
      expect(again.frame()).toMatch(/Mail reader +done/u);
      expect(again.submitted).toEqual([]);
      cleanup();
      const other = await chat([], place("chat-b"));
      await other.type("/team");
      await vi.waitFor(() => expect(other.frame()).toContain("No team in this chat yet."));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a long team of another day opens at once, says that it is read, and stands there when it is", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-team-"));
    try {
      const place = {
        directory: () => path.join(root, "tool-output", "chat-a"),
        mask: (line: string) => line,
      };
      const boards = new TeamBoards(() => ({ text: "move all pages", at: 1_000 }), place);
      boards.messageBegan();
      const of = { teamId: "n", memberId: "m0", partId: "s", task: "" };
      boards.event({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence: 0,
        timestamp: new Date(2_000).toISOString(),
        kind: "agent.task.delegated",
        nodeId: "n",
        metadata: { memberId: "m0", subtaskId: "s", objective: "Move src/a.tsx" },
      });
      const question = "Is the form shared with the order pages, and who changes it? ".repeat(10);
      // The chat starts reading it as it opens, so it has to be long enough to be read still once /team is typed.
      for (let index = 0; index < 60_000; index += 1)
        boards.watch({
          kind: "ask",
          at: 3_000,
          of,
          id: `${index}`,
          to: "m0",
          question,
          context: "",
        });
      boards.messageEnded("ended", "All pages are moved.");
      const { type, stdin, frame, frames } = await chat([], {
        currentSessionId: () => "chat-a",
        teamLog: place,
      });
      await type("/team");
      // Every frame is kept: a fast host reads the team between two looks at the last one.
      await vi.waitFor(() => expect(frames.some((one) => one.includes("Reading this team, it is long"))).toBe(true));
      stdin.write("x");
      // Once it is read the overview can be drawn before the page of its only agent takes its place.
      await vi.waitFor(() => expect(frame()).toMatch(/Chat › move all pages +stopped/u), {
        timeout: 20_000,
      });
      expect(frame()).toContain("No end reported");
      expect(frame()).not.toContain("Reading this team");
      stdin.write(ESC);
      await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("shows nothing of a chat that was deleted, neither in the row nor behind /team", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-team-"));
    try {
      const wipes: (() => void)[] = [];
      const { work, end, type, frame } = await chat([], {
        currentSessionId: () => "chat-a",
        teamLog: {
          directory: () => path.join(root, "tool-output", "chat-a"),
          mask: (line: string) => line,
          onDeleted: (wipe: () => void) => void wipes.push(wipe),
        },
      });
      await work();
      end();
      await vi.waitFor(() => expect(frame()).toContain("1 swarm ended"));
      await type("/team");
      await vi.waitFor(() => expect(frame()).toMatch(/Mail reader +done/u));
      // The chat keeps its id when it is deleted. Its files are still there at this moment.
      for (const wipe of wipes) wipe();
      await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
      expect(frame()).not.toContain("1 swarm ended");
      await type("/team");
      await vi.waitFor(() => expect(frame()).toContain("No team in this chat yet."));
      expect(frame()).not.toContain("The address is never checked.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says the truth in a chat of a version that kept no team", async () => {
    const { type, frame } = await chat([
      { id: "t1", role: "tool", text: "", tool: { name: "delegate_to_society", state: "ok" } },
    ]);
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Nothing is kept of the team in this chat."));
    cleanup();
    // A chat that is opened again has no rows of its tools: whether it had a team is not known.
    const again = await chat([
      { id: "resumed-0", role: "user", text: "look at the shop with five agents" },
      { id: "resumed-1", role: "assistant", text: "Two things are missing." },
    ]);
    await again.type("/team");
    await vi.waitFor(() => expect(again.frame()).toContain("No team is kept in this chat."));
    expect(again.frame()).not.toContain("No team in this chat yet");
  });

  it("a team that was refused in this chat never was one", async () => {
    const { type, frame } = await chat(
      [
        {
          id: "t1",
          role: "tool",
          text: "",
          tool: { name: "delegate_to_society", state: "failed" },
        },
      ],
      {
        teamLog: {
          directory: () => path.join(tmpdir(), "omega-no-such-folder"),
          mask: () => undefined,
        },
      },
    );
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("No team in this chat yet."));
    expect(frame()).not.toContain("Nothing is kept of the team");
  });

  it("/team with a job asks Omega for a team", async () => {
    const { type, submitted } = await chat();
    await type("/team look for mistakes in src");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toMatch(/team of helpers .*look for mistakes in src/u);
  });

  it("a word about the team is no job: the input line says what Enter does, and only a job is sent", async () => {
    const { type, stdin, frame, submitted, work, interrupt } = await chat();
    const typed = async (text: string): Promise<string> => {
      stdin.write("\u0015");
      for (const letter of text) stdin.write(letter);
      await vi.waitFor(() => expect(frame()).toMatch(/Enter (?:opens|says|only|asks)/u));
      return frame().replace(/\s+/gu, " ");
    };
    expect(await typed("/team status")).toContain("Enter opens the board");
    const job = await typed("/team list the TODOs in src");
    expect(job).toContain("Enter asks Omega for a team");
    stdin.write("\u0015");
    for (const word of ["status", "show", "list"]) {
      await type(`/team ${word}`);
      await vi.waitFor(() => expect(frame()).toContain("No team in this chat yet."));
    }
    await type("/team help");
    await vi.waitFor(() => expect(frame()).toMatch(/\/team stop\s+ends\s+them/u));
    await type("/team stop");
    await vi.waitFor(() => expect(frame()).toContain("No agent works now."));
    expect(submitted).toEqual([]);
    // While helpers work: stop asks first, close and status leave them alone.
    await work();
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    await type("/team close");
    await vi.waitFor(() => expect(frame()).toContain("The board is closed, the agents go on."));
    await type("/team stop");
    await vi.waitFor(() =>
      expect(frame()).toMatch(
        /Stop the one that still works\?\s+It cannot go on afterwards\. Omega stops too, so this message gets no answer\.[^❯]*❯ No, keep it\s+Yes, stop it/u,
      ),
    );
    expect(interrupt).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 650));
    stdin.write("y");
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(1));
    expect(submitted).toEqual(["look at the shop"]);
  });

  it("background tasks have a team too: /team shows them, Esc leaves them alone, /team stop ends them", async () => {
    const cancelBackgroundTask = vi.fn();
    const { type, stdin, frame, submitted, end, handlers, interrupt } = await chat([], {
      cancelBackgroundTask,
    });
    await type("please use five agents");
    await vi.waitFor(() => expect(submitted).toHaveLength(1));
    handlers.onStatus({ busy: true, statusLabel: "working" });
    for (const [index, name] of ["MacBook Air", "Dell XPS"].entries())
      handlers.onTeamWatch?.({
        kind: "lane",
        at: Date.now(),
        id: `bg-${index + 1}`,
        role: "Researcher",
        task: `Look at the ${name}`,
        by: "omega",
      });
    await vi.waitFor(() => expect(frame()).toMatch(/2 agents waiting/u));
    for (const id of ["bg-1", "bg-2"])
      handlers.onTeamWatch?.({ kind: "lane-turn", at: Date.now(), id });
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    // Its question calls it by the name of its row.
    handlers.onApproval({
      id: "c1",
      command: "npm run probe",
      risk: "high",
      origin: "bg-1 · Researcher",
      askedBy: { memberId: "bg-1", lane: "bg-1", task: "Look at the MacBook Air" },
    } as Parameters<TuiEventHandlers["onApproval"]>[0]);
    await vi.waitFor(() => expect(frame()).toContain("MacBook Air, one of your 2 agents, asks."));
    expect(frame()).not.toContain("bg-1 ·");
    await vi.waitFor(() =>
      expect(frame()).toMatch(/MacBook Air waits for your answer|MacBook Air, one of your 2 agents, asks/u),
    );
    handlers.onApprovalResolved?.("c1");
    await vi.waitFor(() => expect(frame()).not.toContain("bg-1 · Researcher asks."));
    // Ctrl+A is for the team of the message; here it is one, afterwards it goes to the start of the line.
    // No question about them: the message can be stopped, they go on.
    stdin.write(ESC);
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(1));
    end();
    await vi.waitFor(() => expect(frame()).toMatch(/2 agents working/u));
    stdin.write(CTRL_A);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(frame()).not.toContain("Esc back");
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    expect(frame()).toMatch(/MacBook Air +working/u);
    expect(frame()).toMatch(/Dell XPS +working/u);
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    await type("/team stop");
    await vi.waitFor(() => expect(frame()).toContain("Stop both agents?"));
    expect(cancelBackgroundTask).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 650));
    stdin.write("y");
    await vi.waitFor(() =>
      expect(cancelBackgroundTask.mock.calls).toEqual([
        ["bg-1", true],
        ["bg-2", true],
      ]),
    );
    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+A opens the board on an empty line while the team works; with words in the line it goes to their start", async () => {
    const { work, stdin, frame } = await chat();
    await work();
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    stdin.write("world");
    await vi.waitFor(() => expect(frame()).toContain("world"));
    stdin.write(CTRL_A);
    stdin.write("hello ");
    await vi.waitFor(() => expect(frame()).toContain("hello world"));
    expect(frame()).not.toContain("Esc back");
    stdin.write("\u0015");
    stdin.write("\u000b");
    await vi.waitFor(() => expect(frame()).not.toContain("world"));
    stdin.write(CTRL_A);
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
  });

  it("shows the team of a chat that is sent trees only, and says that the messages do not reach it", async () => {
    const { handlers, type, frame, stdin } = await chat();
    const tree: SocietyEvent[] = [
      { kind: "plan", nodeId: "root", title: "research the market" },
      {
        kind: "agent.start",
        nodeId: "root",
        agentId: "researcher",
        label: "web-scout",
        task: "scan the market",
      },
    ];
    handlers.onStatus({ busy: true, statusLabel: "working" });
    handlers.onSocietyTree?.(foldSocietyTree(tree));
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    expect(frame()).toContain("What it does and says does not reach this window.");
    expect(frame()).toMatch(/Chat › research the market +working/u);
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    handlers.onSocietyTree?.(
      foldSocietyTree([
        ...tree,
        {
          kind: "agent.start",
          nodeId: "root",
          agentId: "critic",
          label: "critic",
          task: "check it",
        },
      ]),
    );
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    // One more helper came: now both have a row.
    await vi.waitFor(() => expect(frame()).toMatch(/Helper 2 +working +Check it/u));
    expect(frame()).not.toContain("Read what they");
  });
});

describe("Esc in the chat while helpers work", () => {
  const rest = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  it("asks first, any other key goes on, and the second Esc stops all", async () => {
    const { work, stdin, frame, interrupt } = await chat();
    await work();
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    stdin.write(ESC);
    await vi.waitFor(() =>
      expect(frame()).toMatch(
        /Stop the agent\? (?:It cannot go on afterwards\. Esc again stops it, any other key goes on|Esc again: yes, any other key: no)/u,
      ),
    );
    stdin.write("h");
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    expect(frame()).toMatch(/^ *❯ h▍?/mu);
    expect(interrupt).not.toHaveBeenCalled();
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain("Stop the agent?"));
    // A second Esc of the same moment does not count yet.
    stdin.write(ESC);
    await rest(120);
    expect(interrupt).not.toHaveBeenCalled();
    await rest(650);
    stdin.write(ESC);
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(1));
  });

  it("asks again for the next team: a question that nobody answered goes with its message", async () => {
    const { work, stdin, frame, interrupt, end, submitted } = await chat();
    await work();
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain("Stop the agent?"));
    end();
    await vi.waitFor(() => expect(frame()).toContain("1 swarm ended"));
    submitted.length = 0;
    await work("run-2");
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    expect(frame()).not.toContain("Stop the agent?");
    await rest(700);
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain("Stop the agent?"));
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("stops nothing for a person who presses Esc many times to get out of the board", async () => {
    const { work, stdin, frame, interrupt, type } = await chat();
    await work();
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    for (let index = 0; index < 12; index += 1) {
      stdin.write(ESC);
      await rest(120);
    }
    expect(interrupt).not.toHaveBeenCalled();
    expect(frame()).not.toContain("Esc back");
    expect(frame()).not.toContain("Stop the agent?");
  });

  it("stops at once, as before, when no helper works", async () => {
    const { handlers, stdin, interrupt, type } = await chat();
    await type("hello");
    handlers.onStatus({ busy: true, statusLabel: "working" });
    await rest(30);
    stdin.write(ESC);
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledTimes(1));
  });
});

describe("the agents in the chat while they work", () => {
  it("has one row below the box without the full screen, and the numbers of the live row and of the sum are the same", async () => {
    const { work, frame, end } = await chat();
    await work();
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    await vi.waitFor(() => expect(frame()).toContain("· 1 swarm, 1 agent working"));
    await vi.waitFor(() => expect(frame()).toMatch(/shop +swarm of 2 +1 working .*1 of 2 done *\n/u), { timeout: 9_000 });
    expect(frame()).not.toMatch(/Mail reader +done/u);
    end();
    await vi.waitFor(() => expect(frame()).toMatch(/shop +swarm of 2 +1 stopped .*1 of 2 done *\n/u));
  }, 20_000);

  it("Down and Enter open the board at once: no second list in between", async () => {
    const { work, frame, stdin } = await chat();
    await work();
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(frame()).toMatch(/❯ 1 agent: see what it does, or stop it/u));
    stdin.write("\r");
    await vi.waitFor(() => expect(frame()).toContain("Stop Omega and the one that still works"));
    expect(frame()).toMatch(/Login reader +working/u);
    // One Esc leads to the chat: the answer may stand there by then, and the list would cover its end.
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    expect(frame()).not.toMatch(/Running now|Enter chooses/u);
  });

  it("your message stands there once after the board was open, also under the line about what Omega may do", async () => {
    const { work, frame, stdin } = await chat([
      { id: "start-safety-1", role: "system", text: "It asks before it edits files." },
    ]);
    await work();
    await vi.waitFor(() => expect(frame()).toMatch(/Waiting for the agents/u));
    const before = frame().split("look at the shop").length;
    stdin.write(CTRL_O);
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    expect(frame().split("look at the shop")).toHaveLength(before);
  });
});

describe("a helper that asks", () => {
  it("is named in the row, on the board and on the card, and with its name the card offers and opens on the same as without", async () => {
    const plain = await chat();
    await plain.work();
    plain.ask("a1");
    const asked = "Omega wants to run npm run probe";
    await vi.waitFor(() => expect(plain.frame()).toContain(asked));
    expect(plain.frame()).not.toMatch(/foreground| asks\./u); // the chat itself asks
    const named = await chat();
    await named.work();
    named.ask("a1", {
      askedBy: {
        teamId: "root",
        memberId: "candidate-0-login-reader",
        partId: "candidate-0-login-reader",
        task: "",
      },
    });
    await vi.waitFor(() =>
      expect(named.frame()).toContain("Login reader, one of your 2 agents, asks."),
    );
    await vi.waitFor(() =>
      // The other one is done: nobody goes on meanwhile.
      expect(named.frame()).toMatch(/Login reader waits for your answer|Login reader, one of your 2 agents, asks/u),
    );
    const cardOf = (frame: string): string =>
      frame
        .slice(frame.indexOf(asked), frame.lastIndexOf("Esc denies")) // the row below the card says whose it is
        .replace(/\n[^\n]* asks\. *│? *(?=\n)/u, "")
        .replace(/\s+/gu, " ");
    expect(cardOf(plain.frame())).toMatch(/❯ No /u);
    // Both cards are drawn step by step, each at its own moment.
    await vi.waitFor(() => expect(cardOf(named.frame())).toBe(cardOf(plain.frame())));
  });
});

describe("a question while the board is open", () => {
  it("the page of an agent leads to the question of that agent, also when others wait before it", async () => {
    const { work, type, frame, stdin, ask, handlers } = await chat();
    await work();
    handlers.onSocietyBoardEvent?.({
      protocol: "omega-society-tree-event/v0", runId: "run", sequence: 50, timestamp: new Date().toISOString(),
      kind: "agent.task.delegated", nodeId: "root",
      metadata: { memberId: "candidate-2-cart-reader", subtaskId: "candidate-2-cart-reader", objective: "Read src/cart.ts" },
    });
    const by = (memberId: string): object => ({ askedBy: { teamId: "root", memberId, partId: memberId, task: "" } });
    await type("/team");
    await vi.waitFor(() => expect(frame()).toMatch(/Cart reader/u));
    ask("own", { command: "npm run own" });
    ask("login", { command: "npm run login", ...by("candidate-0-login-reader") });
    ask("cart", { command: "npm run cart", ...by("candidate-2-cart-reader") });
    await vi.waitFor(() => expect(frame()).toMatch(/Cart reader +needs you/u));
    for (let n = 0; n < 12 && !/❯ Cart reader/u.test(frame()); n += 1) {
      stdin.write("\u001b[B");
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    expect(frame()).toMatch(/❯ Cart reader/u);
    stdin.write("\r");
    await vi.waitFor(() => expect(frame()).toContain("Omega wants to run npm run cart"));
    expect(frame()).toContain("Cart reader, one of your 3 agents, asks.");
    // The others still wait, and come in their order.
    handlers.onApprovalResolved?.("cart");
    await vi.waitFor(() => expect(frame()).toContain("Omega wants to run npm run own"));
    handlers.onApprovalResolved?.("own");
    await vi.waitFor(() => expect(frame()).toContain("Omega wants to run npm run login"));
    handlers.onApprovalResolved?.("login");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
  });

  it("does not tear the board away, and a key of that moment answers nothing", async () => {
    const { work, type, frame, stdin, ask, decisions, handlers } = await chat();
    await work();
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    stdin.write("j");
    await vi.waitFor(() => expect(frame()).toMatch(/❯ Mail reader/u));
    // The question and three keys come in the same moment.
    ask("a1");
    stdin.write("1");
    stdin.write("y");
    stdin.write("\r");
    await vi.waitFor(() => expect(frame()).toContain("Omega asks something"));
    expect(frame()).toContain("Esc back");
    expect(decisions).toEqual([]);
    stdin.write(ESC);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(decisions).toEqual([]);
    // The mark is on Omega's row: Enter leads to the card, and after the answer the board is back.
    stdin.write("g");
    stdin.write("\r");
    await vi.waitFor(() => expect(frame()).toContain("npm run probe"));
    expect(frame()).not.toContain("Esc back");
    handlers.onApprovalResolved?.("a1");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
  });

  it("a second key that was meant for the board is no answer to the card behind it", async () => {
    const rest = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
    for (const keys of [
      [ESC, ESC],
      [ESC, ESC, ESC, ESC],
      ["g", "\r", "\r"],
      ["g", "\r", ESC],
    ]) {
      const { work, type, frame, stdin, ask, decisions } = await chat();
      await work();
      await type("/team");
      await vi.waitFor(() => expect(frame()).toContain("Esc back"));
      ask("a1");
      await vi.waitFor(() => expect(frame()).toContain("Omega asks something"));
      const spent = keys.length > 3 ? 2 : keys.length;
      for (const key of keys.slice(0, spent)) {
        stdin.write(key);
        await rest(300);
      }
      expect(frame()).toContain("npm run probe");
      expect(frame()).toContain("too early, this had only just opened");
      expect(decisions).toEqual([]);
      // The card was there long enough now: the next one counts.
      await rest(1_200);
      stdin.write(ESC);
      await vi.waitFor(() => expect(decisions).toEqual(["a1 deny"]));
      cleanup();
    }
  }, 30_000);

  it("a person who presses Esc many times to get out of the board does not say no to the card behind it", async () => {
    const { work, type, frame, stdin, ask, decisions } = await chat();
    await work();
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    ask("a1");
    await vi.waitFor(() => expect(frame()).toContain("Omega asks something"));
    for (let index = 0; index < 12; index += 1) {
      stdin.write(ESC);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    expect(frame()).toContain("npm run probe");
    expect(decisions).toEqual([]);
  }, 15_000);

  it("a card that comes just after the board was closed does not take its key either", async () => {
    const { work, type, frame, stdin, ask, decisions } = await chat();
    await work();
    await type("/team");
    await vi.waitFor(() => expect(frame()).toContain("Esc back"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("Esc back"));
    ask("a1");
    await vi.waitFor(() => expect(frame()).toContain("npm run probe"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain("too early, this had only just opened"));
    expect(decisions).toEqual([]);
  });

  it("leaves the wheel and the clicks to the board until the person goes to the question", async () => {
    const stdout = process.stdout as NodeJS.WriteStream & { isTTY?: boolean };
    const wasTty = stdout.isTTY;
    const written: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((part: string | Uint8Array) => {
      written.push(String(part));
      return true;
    }) as typeof process.stdout.write);
    stdout.isTTY = true;
    try {
      const { work, type, frame, stdin, ask } = await chat();
      await work();
      await type("/team");
      await vi.waitFor(() => expect(written).toContain(MOUSE_ENABLE));
      const offs = (): number => written.filter((part) => part === MOUSE_DISABLE).length;
      const before = offs();
      ask("a1");
      await vi.waitFor(() => expect(frame()).toContain("Omega asks something"));
      expect(offs()).toBe(before);
      stdin.write("g");
      stdin.write("\r");
      await vi.waitFor(() => expect(offs()).toBe(before + 1));
    } finally {
      stdout.isTTY = wasTty;
      vi.restoreAllMocks();
    }
  });

  it("propagates closed-board team updates and live societyTree total updates without going stale", async () => {
    const { type, handlers, frame } = await chat();
    await type("audit the billing engine");
    handlers.onStatus({ busy: true, statusLabel: "working" });
    // First tree establishes rootId with 1 agent and 0 tools; second adds an agent and tool on the same rootId.
    const initialTree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "audit billing" },
      { kind: "plan", nodeId: "step-1", parentId: "root", title: "scan prices" },
      { kind: "plan", nodeId: "step-2", parentId: "root", title: "check totals" },
      { kind: "agent.start", nodeId: "step-1", agentId: "a1", label: "reviewer" },
    ] as readonly SocietyEvent[]);
    handlers.onSocietyTree?.(initialTree);
    await vi.waitFor(() => expect(frame()).toContain("scan prices"), { timeout: 3_000 });
    const grownTree = foldSocietyTree([
      { kind: "plan", nodeId: "root", title: "audit billing" },
      { kind: "plan", nodeId: "step-1", parentId: "root", title: "scan prices" },
      { kind: "plan", nodeId: "step-2", parentId: "root", title: "check totals" },
      { kind: "agent.start", nodeId: "step-1", agentId: "a1", label: "reviewer" },
      { kind: "agent.tool", nodeId: "step-1", agentId: "a1", tool: "file_read" },
      { kind: "agent.end", nodeId: "step-1", agentId: "a1", ok: true },
      { kind: "agent.start", nodeId: "step-2", agentId: "a2", label: "tester" },
    ] as readonly SocietyEvent[]);
    handlers.onSocietyTree?.(grownTree);
    await vi.waitFor(() => expect(frame()).toContain("1 of 2 tasks done"), { timeout: 3_000 });
    // Closed-board updates (task completion, limit wait, and message end) propagate without opening /team.
    handlers.onSocietyBoardEvent?.({
      protocol: "omega-society-tree-event/v0",
      runId: "run-live",
      sequence: 1,
      timestamp: "2026-12-27T12:00:00.000Z",
      kind: "agent.task.delegated",
      nodeId: "root",
      metadata: { memberId: "candidate-0-billing", subtaskId: "candidate-0-billing", objective: "Audit billing" },
    });
    handlers.onStatus({ societyWait: { calls: 2, reason: "rate limit", nextAtMs: Date.now() + 20_000 } });
    await vi.waitFor(() => expect(frame()).toContain("2 requests wait: rate limit"), { timeout: 3_000 });
    handlers.onStatus({ societyWait: undefined });
    handlers.onStatus({ ...STATUS, busy: false });
    await vi.waitFor(() => expect(frame()).toContain("1 agent ended · 1 stopped"), { timeout: 3_000 });
  });
});
