import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ModelProvider } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  asHelper,
  currentHelper,
  tellTurn,
  type TeamWatchEvent,
} from "../../society/member-watch.js";
import { createWatchedWideResearchTool } from "../watched-wide-research.js";
import type { ChatBackgroundTask } from "../background-tasks.js";
import type { ChatTaskPlan } from "../task-tree-tool.js";
import { TASKS_IN_THE_BACKGROUND, TeamBoards } from "./team-boards.js";
import {
  drawTeam,
  FIRST_VIEW,
  openElsewhere,
  openHelpers,
  stopRow,
  teamChatRow,
  type TeamView,
} from "./team-draw.js";
import { openedView, pressTeam } from "./team-keys.js";
import { laneHelper, LaneReports, tellPlan } from "./team-lanes.js";
import { cleaned } from "./team-recorded.test-helper.js";
import type { TeamBoardModel } from "./team-rows.js";

/** Both halves beside each other: the numbers and words of the list and of the messages in one picture. */
const BOTH: TeamView = { ...FIRST_VIEW, shows: "both" };
const WISH = "please use five agents to compare these laptops for me";
const LAPTOPS = ["MacBook Air M4", "Dell XPS 13", "HP Spectre x360"];
const text = (row: readonly { readonly text: string }[]): string =>
  row.map((piece) => piece.text).join("");
const screenOf = (board: TeamBoardModel, view = openedView(BOTH, { board })) => ({
  board,
  view,
  columns: 110,
  rows: 34,
  now: Date.now(),
  controls: false,
});
const drawn = (board: TeamBoardModel): string =>
  drawTeam(screenOf(board)).rows.map(text).join("\n");
const rowOf = (board: TeamBoardModel, columns = 160): string =>
  text(teamChatRow(board, {}, Date.now(), columns, "/team"));
const states = (board: TeamBoardModel): unknown[] =>
  [...board.helpers.values()].map(({ name, end }) => [name, end]);

function chat(place?: ConstructorParameters<typeof TeamBoards>[1]) {
  let wish = WISH;
  const boards = new TeamBoards(() => ({ text: wish, at: Date.now() }), place);
  const to = cleaned({
    onSocietyBoardEvent: (event) => boards.event(event),
    onTeamWatch: (event) => boards.watch(event),
  });
  const tasks: ChatBackgroundTask[] = [];
  const lanes = new LaneReports(
    (event) => to.onTeamWatch(event),
    () => tasks,
  );
  // Each one has its turn at once; that they wait for it is tried in team-turns.test.ts.
  const reports = {
    began: (one: ChatBackgroundTask, by: "you" | "omega"): void => {
      lanes.began(one, by);
      tellTurn((event) => to.onTeamWatch(event), one.id);
    },
    settled: (): void => lanes.settled(),
  };
  const task = (id: string, about: string, planned = true): ChatBackgroundTask => {
    const made = {
      id,
      target: "Researcher",
      task: planned
        ? `Root task: ${WISH}\nNode ${id}: Look at the ${about}\n\nLook at the ${about}.\n\nSuccess criteria:\n- A list.`
        : about,
      status: "running",
      startedAt: new Date().toISOString(),
      ...(planned ? { origin: { node: { title: `Look at the ${about}` } } } : {}),
    } as unknown as ChatBackgroundTask;
    tasks.push(made);
    return made;
  };
  const end = (
    one: ChatBackgroundTask,
    status: "done" | "failed" | "cancelled",
    words = "",
  ): void => {
    Object.assign(one, { status, ...(status === "done" ? { result: words } : { error: words }) });
    reports.settled();
  };
  const usage = (of: ChatBackgroundTask | undefined, inputTokens: number): void =>
    to.onTeamWatch({
      kind: "usage",
      at: Date.now(),
      model: "m",
      inputTokens,
      outputTokens: 0,
      cachedTokens: 0,
      ...(of !== undefined ? { of: laneHelper(of) } : {}),
    });
  return {
    boards,
    to,
    reports,
    task,
    end,
    usage,
    says: (words: string) => {
      wish = words;
      boards.sent();
      boards.messageBegan();
    },
  };
}

/** Holds each answer back until `next`. */
function slowProvider() {
  const open: (() => void)[] = [];
  const made: ModelProvider = {
    id: "made-up",
    supports: ["text"],
    generate: async (request) => {
      const thing = String(request.messages[0]?.content).split("Item: ")[1] ?? "";
      await new Promise<void>((resolve, reject) => {
        open.push(resolve);
        request.signal?.addEventListener("abort", () =>
          reject(new Error("This operation was aborted")),
        );
      });
      return { content: `${thing} is good for writing.` };
    },
  };
  return { made, next: (): void => open.shift()?.() };
}
const rest = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** `wide_research` in the run of a background task, as the chat gives it to every Researcher. */
function readsInTheBackground(
  to: ReturnType<typeof chat>["to"],
  task: ChatBackgroundTask,
  items: number,
) {
  const { made, next } = slowProvider();
  const tool = createWatchedWideResearchTool(made, {
    societyStreamSink: () => (event) => to.onSocietyBoardEvent(event as never),
    teamWatchSink: () => (event) => to.onTeamWatch(event),
  });
  const stop = new AbortController();
  const input = {
    items: Array.from({ length: items }, (_, index) => `laptop-${index + 1}`),
    instruction: "Say what is good about",
    concurrency: 2,
  };
  const done = asHelper(
    laneHelper(task),
    () => tool.execute(input, { signal: stop.signal } as never),
    stop.signal,
  );
  return { next, stop, done };
}

describe("background tasks on the team board", () => {
  it("stand on the board of the message that started them, and the team ends with the last of them", () => {
    const { boards, reports, task, end, usage, says } = chat();
    says(WISH);
    usage(undefined, 1_000);
    const five = LAPTOPS.map((name, index) => task(`bg-${index + 1}`, name));
    for (const one of five) reports.began(one, "omega");
    const board = boards.running!;
    expect(board.job).toBe(WISH);
    expect(states(board)).toEqual(LAPTOPS.map((name) => [name, undefined]));
    expect([...board.helpers.values()][0]?.task).toBe("Look at the MacBook Air M4.");
    // The message ends, they go on.
    boards.messageEnded("ended", "The work is under way.");
    expect(boards.running).toBe(board);
    expect(boards.ended).toBeUndefined();
    expect(board.endedAt).toBeUndefined();
    expect(rowOf(board)).toMatch(/team +3 work in the background .*\/team opens it/u);
    // How long they are at it is there in the smallest window too.
    expect(rowOf(board, 60)).toMatch(/team +3 work in the background · \d+s +\/team opens it$/u);
    expect(rowOf(board, 50)).toMatch(/team +3 work · \d+s +\/team opens it$/u);
    expect(drawn(board)).toMatch(/In the background · 0 done so far · 3 work/u);
    expect(drawn(board)).toMatch(/Omega, this chat +✓ has answered/u);
    expect(drawn(board)).not.toMatch(/Ended|stopped|no end/u);
    usage(five[1], 5_000);
    expect(board.tokens?.input).toBe(6_000);
    expect([...board.helpers.values()][1]?.tokens?.input).toBe(5_000);
    end(five[0]!, "done", "It is light.\nAnd quiet.");
    end(five[1]!, "failed", "Model provider m failed: 429 {}");
    expect(board.endedAt).toBeUndefined();
    end(five[2]!, "done", "It turns round.");
    expect(board.endedAt).toBeDefined();
    expect(boards.running).toBeUndefined();
    expect(boards.ended).toBe(board);
    expect(states(board)).toEqual([
      ["MacBook Air M4", "done"],
      ["Dell XPS 13", "failed"],
      ["HP Spectre x360", "done"],
    ]);
    expect(rowOf(board)).toContain(
      "3 helpers: 2 done, 1 gave no result · Dell XPS 13: the provider had too many requests",
    );
  });

  it("what one of them reads at once stands below it and keeps working when the message has ended", async () => {
    const { boards, to, reports, task, end, says } = chat();
    says(WISH);
    const one = task("bg-1", "five laptops");
    reports.began(one, "omega");
    const read = readsInTheBackground(to, one, 5);
    await rest();
    boards.messageEnded("ended", "I tell you when it is done.");
    const board = boards.running!;
    expect(openHelpers(board)).toBe(3);
    expect(rowOf(board)).toMatch(/0 of 6 done, 3 work, 3 to come in the background/u);
    expect(drawn(board)).not.toMatch(/Ended|stopped|no end|not begun/u);
    expect(drawn(board)).toMatch(/└ Researcher +● working[^\n]*\n[^\n]*waits for its 2 helpers/u);
    expect(drawn(board)).toMatch(/├ laptop-1 +● working/u);
    // Another message in between has nothing to do with them.
    says("what is two and two");
    boards.messageEnded("ended", "Four.");
    expect(boards.boards).toEqual([board]);
    for (let index = 0; index < 5; index += 1) {
      read.next();
      await rest();
    }
    await read.done;
    expect(board.endedAt).toBeUndefined();
    end(one, "done", "All five are good.");
    expect(board.endedAt).toBeDefined();
    expect(board.counts()).toMatchObject({ all: 6, done: 6, stopped: 0, failed: 0 });
    expect(rowOf(board)).toContain("6 helpers: 6 done");
  });

  it("a task the person started has a board of its own, whatever is asked meanwhile", async () => {
    const { boards, to, reports, task, end, says } = chat();
    const one = task("bg-1", "read the things one beside the other", false);
    reports.began(one, "you");
    const read = readsInTheBackground(to, one, 2);
    await rest();
    const board = boards.running!;
    expect(board.job).toBe(TASKS_IN_THE_BACKGROUND);
    expect(rowOf(board)).toMatch(/team +0 of 3 done|team +3 work in the background/u);
    expect(drawn(board)).toMatch(/Omega, this chat +○ is free for you/u);
    says("a job with its own team");
    to.onTeamWatch({ kind: "forming", at: Date.now(), talk: false });
    expect(boards.running).not.toBe(board);
    expect(boards.message?.job).toBe("a job with its own team");
    boards.messageEnded("ended", "Done.");
    expect(boards.running).toBe(board);
    expect(openHelpers(board)).toBe(3);
    read.next();
    read.next();
    await read.done;
    end(one, "done", "All read.");
    expect(board.counts()).toMatchObject({ all: 3, done: 3 });
    // The next one has nothing to go on with: a new board.
    reports.began(task("bg-2", "another one", false), "you");
    expect(boards.running).not.toBe(board);
  });

  it("a stop reaches the task and is said as a stop, for everybody it had put to work", async () => {
    const { boards, to, reports, task, end, says } = chat();
    says(WISH);
    const one = task("bg-1", "five laptops");
    reports.began(one, "omega");
    const read = readsInTheBackground(to, one, 5);
    await rest();
    boards.messageEnded("ended", "Later.");
    const board = boards.running!;
    const lane = [...board.helpers.values()][0]!;
    const screen = screenOf(board, { ...openedView(BOTH, { board }), chosen: lane.id });
    const asked = pressTeam(screen, "x", {});
    const sure = pressTeam({ ...screen, view: asked.view, now: Date.now() + 1_000 }, "y", {});
    expect(sure.effect).toMatchObject({ kind: "stop", helper: { memberId: "bg-1" } });
    board.stopping(lane);
    read.stop.abort();
    await read.done;
    end(one, "cancelled", "cancelled by operator");
    expect(board.counts()).toMatchObject({ all: 3, stopped: 3, failed: 0 });
    expect(new Set([...board.helpers.values()].map(({ reason }) => reason))).toEqual(
      new Set(["you stopped it"]),
    );
    expect(drawn(board)).toMatch(
      /You stopped it after \d+s · 0 of 6 done · 3 stopped · 3 not begun/u,
    );
  });

  it("its question to the person stands at its row, also when the message has ended, and the row names no key then", () => {
    const { boards, reports, task, says } = chat();
    says(WISH);
    const one = task("bg-1", "laptops");
    reports.began(one, "omega");
    boards.messageEnded("ended", "Later.");
    const board = boards.running!;
    boards.asking([{ id: "c1", what: "https://example.com/prices", by: laneHelper(one) }]);
    expect(board.omegaAsks).toBeUndefined();
    expect(rowOf(board)).toMatch(/helper +Researcher needs you/u);
    expect(rowOf(board)).not.toContain("/team");
    boards.answered("c1", "yes, once");
    boards.asking([]);
    expect(rowOf(board)).toMatch(/Researcher works in the background .*\/team opens it/u);
    expect(rowOf(board, 60)).toMatch(/helper +Researcher works · \d+s +\/team opens it$/u);
    expect(board.feed.kept.map(({ kind }) => kind)).toEqual([
      "wish",
      "tasks",
      "final",
      "needs",
      "allowed",
    ]);
  });

  it("what you allowed stands in the messages, and two tasks of one helper are not two helpers", () => {
    const { boards, to, reports, task, says } = chat();
    says(WISH);
    const one = task("bg-1", "laptops");
    reports.began(one, "omega");
    const board = boards.running!;
    boards.asking([{ id: "c1", what: "https://example.com/prices", by: laneHelper(one) }]);
    boards.answered("c1", "yes, once");
    const feed = drawTeam(screenOf(board, { ...BOTH, chosen: "omega" })).rows.map(text);
    expect(feed.join("\n")).toMatch(/you → Researcher · yes, once/u);
    for (const [sequence, subtaskId] of ["a", "b"].entries())
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence,
        timestamp: new Date().toISOString(),
        kind: "agent.task.delegated",
        nodeId: "n",
        metadata: { memberId: "m", subtaskId, objective: `Read src/${subtaskId}.ts` },
      });
    boards.messageEnded("stopped by you", undefined);
    reports.settled();
    Object.assign(one, { status: "done", result: "Good." });
    reports.settled();
    // The message was stopped, the background task was not: the row says of whom it is true.
    expect(rowOf(board)).toContain(
      "team    3 tasks: 1 done, 2 gave no result · a.ts: you stopped it",
    );
  });

  it("a task of the plan that nobody began is said, during the work and at the end", () => {
    const { boards, to, reports, task, end, says } = chat();
    const lanes = ["researcher", "researcher", "society", "direct"] as const;
    const plan = {
      mode: "tree",
      nodes: lanes.map((lane) => ({ lane })),
    } as unknown as ChatTaskPlan;
    says(WISH);
    tellPlan(to.onTeamWatch, { mode: "single", rationale: "One task is enough." });
    expect(boards.message).toBeUndefined();
    tellPlan(to.onTeamWatch, plan);
    // A plan alone is no team.
    expect(boards.running?.exists ?? false).toBe(false);
    const two = LAPTOPS.slice(0, 2).map((name, index) => task(`bg-${index + 1}`, name));
    for (const one of two) reports.began(one, "omega");
    boards.messageEnded("ended", "Later.");
    const board = boards.running!;
    expect(rowOf(board)).toMatch(/team +0 of 3 done, 2 work, 1 to come in the background/u);
    for (const one of two) end(one, "done", "Good.");
    expect(rowOf(board)).toContain("3 tasks: 2 done, 1 not begun");
    expect(drawn(board)).toMatch(/2 of 3 done · 1 not begun/u);
    expect(drawn(board)).toMatch(/Rest +1 task was never begun/u);
    // The team that does the third task takes it off the list.
    says(WISH);
    tellPlan(to.onTeamWatch, plan);
    to.onTeamWatch({ kind: "forming", at: Date.now(), talk: false, planned: true });
    expect(boards.message?.toBegin).toBe(2);
  });

  it("what Omega does itself of its plan, after all helpers are done, is no helper that has not begun", () => {
    const plan = {
      mode: "tree",
      nodes: ["researcher", "researcher", "society", "sandbox"].map((lane) => ({ lane })),
    } as unknown as ChatTaskPlan;
    const played = (last: "done" | "failed", how: "ended" | "stopped by you"): TeamBoardModel => {
      const { boards, to, reports, task, end, says } = chat();
      says(WISH);
      tellPlan(to.onTeamWatch, plan);
      const two = LAPTOPS.slice(0, 2).map((name, index) => task(`bg-${index + 1}`, name));
      for (const one of two) reports.began(one, "omega");
      const board = boards.running!;
      end(two[0]!, "done", "Good.");
      end(two[1]!, last, "Good.");
      expect(rowOf(board)).toContain("2 to come");
      boards.messageEnded(how, how === "ended" ? "I built the rest myself." : undefined);
      return board;
    };
    const whole = played("done", "ended");
    expect(rowOf(whole)).toMatch(/2 helpers: 2 done|2 tasks: 2 done/u);
    expect(drawn(whole)).not.toMatch(/not begun|never begun|to come/u);
    // Where one failed, or you stopped it, somebody may miss the rest: it is said.
    expect(rowOf(played("failed", "ended"))).toContain("2 not begun");
    expect(rowOf(played("done", "stopped by you"))).toContain("2 not begun");
  });

  it("the row and /team name the same team, also when background tasks end after a later team", () => {
    const { boards, to, reports, task, end, says } = chat();
    says(WISH);
    const two = LAPTOPS.slice(0, 2).map((name, index) => task(`bg-${index + 1}`, name));
    for (const one of two) reports.began(one, "omega");
    boards.messageEnded("ended", "Later.");
    const first = boards.running!;
    says("make me a small city game");
    to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "r",
      sequence: 0,
      timestamp: new Date().toISOString(),
      kind: "agent.task.delegated",
      nodeId: "n",
      metadata: { memberId: "m", objective: "Read src/a.ts" },
    });
    const later = boards.message!;
    expect(boards.toOpen).toBe(later);
    boards.messageEnded("stopped by you", undefined);
    for (const one of two) end(one, "done", "Good.");
    expect(boards.newest).toBe(later);
    expect(boards.inRow).toBe(first);
    expect(boards.toOpen).toBe(first);
    // The next message takes the row away: then it is the newest again.
    says("thanks");
    expect(boards.inRow).toBeUndefined();
    expect(boards.toOpen).toBe(later);
  });

  it("a task that was stopped before its turn and is given again was not tried before", () => {
    const { boards, to, task, says } = chat();
    says(WISH);
    const one = task("bg-1", "laptops");
    const tell = (event: TeamWatchEvent): void => to.onTeamWatch(event);
    const lane = { at: 1, id: one.id, role: "Researcher", task: one.task, by: "omega" } as const;
    tell({ kind: "lane", ...lane });
    // A report of its own says as well that its turn has come.
    const board = boards.running!;
    const [helper] = board.helpers.values();
    expect(helper?.queued).toBe(true);
    tell({ kind: "lane-end", at: 2, id: one.id, how: "stopped", text: "cancelled" });
    expect(helper?.end).toBe("not begun");
    tell({ kind: "lane", ...lane, at: 3 });
    expect([helper?.end, helper?.queued, helper?.tries]).toEqual([undefined, true, undefined]);
    to.onTeamWatch({
      kind: "usage",
      at: 4,
      of: laneHelper(one),
      model: "m",
      inputTokens: 5,
      outputTokens: 1,
      cachedTokens: 0,
    });
    expect([helper?.queued, helper?.begunAt]).toEqual([undefined, 4]);
  });

  it("a message that waits its turn leaves the row and the key to the team at work", () => {
    const { boards, reports, task, says } = chat();
    says(WISH);
    reports.began(task("bg-1", "laptops"), "omega");
    const board = boards.message!;
    boards.sent();
    expect([boards.ofNewest, boards.inRow]).toEqual([board, board]);
    boards.messageEnded("ended", "Later.");
    expect(boards.ofNewest).toBe(board);
    // Now it is its turn.
    boards.messageBegan();
    expect(boards.ofNewest).toBeUndefined();
    expect(boards.inRow).toBe(board);
  });

  it("a command that keeps the chat busy takes neither the row nor the key of the last team", () => {
    const { boards, reports, task, end, says } = chat();
    says(WISH);
    const one = task("bg-1", "laptops");
    reports.began(one, "omega");
    boards.messageEnded("ended", "Later.");
    end(one, "done", "Good.");
    const board = boards.ended!;
    // `/compact`: busy, and no message was sent.
    boards.messageBegan();
    boards.messageEnded("ended", undefined);
    expect([boards.ofNewest, boards.inRow]).toEqual([board, board]);
    boards.sent();
    expect([boards.ofNewest, boards.inRow]).toEqual([undefined, undefined]);
  });

  it("what came out is what they found, not what Omega said before they were done", () => {
    const { boards, reports, task, end, says } = chat();
    says(WISH);
    const five = LAPTOPS.map((name, index) => task(`bg-${index + 1}`, name));
    for (const one of five) reports.began(one, "omega");
    boards.messageEnded("ended", "Three of them look at the laptops now.");
    const board = boards.running!;
    expect(drawn(board)).toContain("“Three of them look at the laptops now");
    // The answer is a moment old when they are done.
    board.over = { at: Date.now() - 60_000, how: "ended" };
    end(five[0]!, "done", "It is light.\nAnd quiet.");
    end(five[1]!, "failed", "");
    end(five[2]!, "done", "It turns round.");
    const text = drawTeam(screenOf(board, { ...BOTH, chosen: "omega" })).rows.map(
      (row) =>
        row
          .map((piece) => piece.text)
          .join("")
          .split(" │ ")[0],
    );
    const left = text.join("\n");
    expect(left).toMatch(/MacBook Air M4: “It is light\.”/u);
    expect(left).toMatch(/HP Spectre x360: “It turns round\.”/u);
    expect(left).not.toMatch(/look at the laptops now|in the chat/u);
  });

  it("/team stop names those of another team that go on", () => {
    const { boards, to, reports, task, says } = chat();
    says(WISH);
    const two = LAPTOPS.slice(0, 2).map((name, index) => task(`bg-${index + 1}`, name));
    for (const one of two) reports.began(one, "omega");
    boards.messageEnded("ended", "Later.");
    const first = boards.running!;
    says("make me a small city game");
    to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "r",
      sequence: 0,
      timestamp: new Date().toISOString(),
      kind: "agent.task.delegated",
      nodeId: "n",
      metadata: { memberId: "m", objective: "Read src/a.ts" },
    });
    const later = boards.message!;
    expect(openElsewhere(boards.boards, later)).toBe(2);
    expect(openElsewhere(boards.boards, first)).toBe(1);
    const asks = (board: TeamBoardModel): string => {
      const view = { ...FIRST_VIEW, question: { at: Date.now() } };
      const elsewhere = openElsewhere(boards.boards, board);
      return drawTeam({ ...screenOf(board, view), elsewhere })
        .rows.map(text)
        .join(" ")
        .replace(/\s+/gu, " ");
    };
    expect(asks(later)).toContain("/continue goes on. 2 others in the background go on.");
    expect(asks(first)).toContain("1 other of another team goes on.");
  });

  it("only what the person asked for is said to be a stop of the person", () => {
    const work = (how: "ended" | "stopped by you") => {
      const made = chat();
      made.says(WISH);
      const both = [made.task("bg-1", "MacBook Air"), made.task("bg-2", "Dell XPS")];
      for (const one of both) made.reports.began(one, "omega");
      made.boards.messageEnded(how, undefined);
      return { ...made, both, board: made.boards.running! };
    };
    // Esc in the message, and the background tasks finish.
    const esc = work("stopped by you");
    for (const one of esc.both) esc.end(one, "done", "Good.");
    expect(esc.board.endedHow).toBe("ended");
    expect(rowOf(esc.board)).toContain("team    2 helpers: 2 done");
    expect(drawn(esc.board)).toMatch(/Ended after/u);
    // One is stopped, the other one finishes.
    const one = work("ended");
    one.end(one.both[0]!, "cancelled", "cancelled by operator");
    one.end(one.both[1]!, "done", "Good.");
    expect(one.board.endedHow).toBe("ended");
    expect(rowOf(one.board)).toContain("1 gave no result · MacBook Air: you stopped it");
    // Omega is closed while they work.
    const closed = work("ended");
    closed.end(closed.both[0]!, "cancelled", "cancelled during background runtime shutdown");
    expect(closed.board.endedHow).toBe("closed");
    expect([...closed.board.helpers.values()].map(({ reason }) => reason)).toEqual([
      expect.stringMatching(/^Omega was closed at/u),
      expect.stringMatching(/^Omega was closed at/u),
    ]);
    expect(drawn(closed.board)).not.toContain("ou stopped it");
  });

  it("Esc asks about the helpers of the message only", () => {
    const { boards, to, reports, task, says } = chat();
    says(WISH);
    reports.began(task("bg-1", "laptops"), "omega");
    expect(openHelpers(boards.message!, "of the message")).toBe(0);
    to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "r",
      sequence: 0,
      timestamp: new Date().toISOString(),
      kind: "agent.task.delegated",
      nodeId: "n",
      metadata: { memberId: "m", objective: "Read src/a.ts" },
    });
    expect(openHelpers(boards.message!)).toBe(2);
    expect(text(stopRow(boards.message!, 110))).toContain("Stop the helper?");
  });

  it("is kept with the chat, also what ended after the message", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "omega-team-background-"));
    try {
      const place = { directory: () => directory, mask: (line: string) => line };
      const { boards, reports, task, end, says } = chat(place);
      says(WISH);
      const two = LAPTOPS.slice(0, 2).map((name, index) => task(`bg-${index + 1}`, name));
      for (const one of two) reports.began(one, "omega");
      boards.messageEnded("ended", "Later.");
      end(two[0]!, "done", "It is light.");
      await new Promise((resolve) => setTimeout(resolve, 350));
      const again = new TeamBoards(() => ({ text: "", at: 0 }), place);
      again.restore();
      const board = again.newest!;
      expect(board.job).toBe(WISH);
      expect(states(board)).toEqual([
        ["MacBook Air M4", "done"],
        ["Dell XPS 13", "stopped"],
      ]);
      expect([...board.helpers.values()][1]?.reason).toMatch(/^Omega was closed at/u);
      expect(board.endedAt).toBeDefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("a board begins only with a message that is answered", () => {
  const TREE = {
    rootId: "elastic-root",
    nodes: new Map([
      [
        "elastic-root",
        { id: "elastic-root", title: "x", agents: [{ id: "a", label: "a", status: "running" }] },
      ],
    ]),
  } as never;

  it("nothing that comes late begins one, and a tree changes nothing on a team that ended", () => {
    for (const place of [undefined, { directory: () => "/nowhere", mask: () => undefined }]) {
      const { boards, to, says } = chat(place);
      const event = (kind: string, sequence: number, runId = "elastic-1"): void =>
        to.onSocietyBoardEvent({
          protocol: "omega-society-tree-event/v0",
          runId,
          sequence,
          timestamp: new Date().toISOString(),
          kind,
          nodeId: "elastic-root",
          metadata: {
            memberId: "a",
            objective: "Read src/a.ts",
            ok: false,
            summary: "member failed: aborted",
          },
        });
      says(WISH);
      event("agent.task.delegated", 0);
      boards.messageEnded("stopped by you", undefined);
      const board = boards.ended!;
      const ended = board.endedAt;
      boards.tree(TREE);
      const late: TeamWatchEvent[] = [
        { kind: "forming", at: 1, talk: false },
        { kind: "tasks", at: 1, runId: "elastic-2", tasks: 9 },
      ];
      for (const one of late) to.onTeamWatch(one);
      event("agent.task.delegated", 0, "elastic-2");
      expect(boards.boards).toEqual([board]);
      expect(boards.running).toBeUndefined();
      // The end that the run reports a moment later is the stop, no failure.
      event("agent.task.completed", 1);
      expect(board.counts()).toMatchObject({ all: 1, stopped: 1, failed: 0 });
      expect([...board.helpers.values()][0]?.reason).toBe("you stopped it");
      expect(board.endedAt).toBe(ended);
    }
  });

  it("tokens of a background task that is not known here are nobody's, and a request before the team is Omega's", () => {
    const { boards, to, usage, task, says } = chat();
    says(WISH);
    usage(task("bg-9", "something of another chat"), 9_000);
    usage(undefined, 1_000);
    to.onTeamWatch({ kind: "forming", at: Date.now(), talk: false });
    expect(boards.running?.tokens?.input).toBe(1_000);
  });

  it("a helper that a background task starts is known to belong to it, however deep", () => {
    asHelper({ memberId: "bg-1", lane: "bg-1", task: "t" }, () =>
      asHelper({ memberId: "thing-1", task: "x" }, () =>
        expect(currentHelper()?.lane).toBe("bg-1"),
      ),
    );
    asHelper({ memberId: "m", task: "t" }, () => expect(currentHelper()?.lane).toBeUndefined());
  });
});
