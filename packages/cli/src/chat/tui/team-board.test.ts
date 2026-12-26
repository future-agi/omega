import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import { announceTeam, PLAN_RUN, type TeamWatchEvent } from "../../society/member-watch.js";
import { cells } from "./team-cells.js";
import { TeamBoards } from "./team-boards.js";
import {
  drawTeam,
  FIRST_VIEW,
  lifeOf,
  teamAbove,
  teamChatRow,
  teamInRun,
  type TeamScreen,
  type TeamView,
} from "./team-draw.js";
import {
  clickTeam,
  openedView,
  pressTeam,
  QUESTION_READ_MS,
  wheelTeam,
  type TeamKey,
} from "./team-keys.js";
import { FOLD_LEVELS, teamItems } from "./team-list.js";
import { helperName, nameKey } from "./team-names.js";
import { doingOf, endsIn, stateOf, type TeamBoardModel, timeOfHelper } from "./team-rows.js";
import { cleaned, recordedTeam, type RecordedTeam, workOf } from "./team-recorded.test-helper.js";
import {
  couldNotDo,
  ELASTIC_FAILED,
  firstSentence,
  LEASE_LOST,
  teamEndOf,
  TIMED_OUT,
  withoutSigns,
} from "./team-words.js";

const START = Date.parse("2026-12-25T10:00:00.000Z");
const JOB = "Let a team check the shop code, one helper for each file";

function team(at = START): {
  readonly boards: TeamBoards;
  readonly to: ReturnType<typeof cleaned>;
  readonly board: () => TeamBoardModel;
} {
  const boards = new TeamBoards(() => ({ text: JOB, at }));
  boards.messageBegan();
  const to = cleaned({
    onSocietyBoardEvent: (event) => boards.event(event),
    onTeamWatch: (event) => boards.watch(event),
  });
  return { boards, to, board: () => boards.running ?? boards.ended ?? boards.newest! };
}

function played(name: RecordedTeam, until = Number.POSITIVE_INFINITY) {
  const { start, steps } = recordedTeam(name);
  const made = team(start - 1_000);
  made.to.onTeamWatch({
    kind: "forming",
    at: start - 500,
    talk: name !== "tree30b",
    ...(name === "team5" ? { helperLimitMs: 180_000 } : {}),
  });
  let last = start;
  for (const step of steps)
    if (step.ms <= until) {
      step.play(made.to);
      last = start + step.ms;
    }
  return { ...made, start, now: Number.isFinite(until) ? start + until : last };
}

/** `count` helpers of one team, the first `done` of them with a result. */
function many(count: number, done: number, talk = 0) {
  const made = team();
  let sequence = 0;
  const event = (kind: string, memberId: string, data: object, ms: number): void =>
    made.to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "r",
      sequence: sequence++,
      timestamp: new Date(START + ms).toISOString(),
      kind,
      nodeId: "n",
      metadata: { memberId, subtaskId: `s-${memberId}`, ...data },
    });
  for (let index = 0; index < count; index += 1)
    event(
      "agent.task.delegated",
      `candidate-${index}-mover`,
      { objective: `Move src/pages/page${index}.tsx to the new form` },
      index * 1_100,
    );
  for (let index = 0; index < done; index += 1)
    event(
      "agent.task.completed",
      `candidate-${index}-mover`,
      { ok: true, summary: `Moved page ${index}. Nothing else.` },
      count * 1_100 + index,
    );
  for (let index = 0; index < talk; index += 1) {
    const of = {
      teamId: "n",
      memberId: `candidate-${done + (index % Math.max(1, count - done))}-mover`,
      partId: `s-candidate-${done + (index % Math.max(1, count - done))}-mover`,
      task: "",
    };
    const ask = {
      at: START + count * 1_200 + index,
      of,
      id: `a${index}`,
      to: `candidate-${(index * 7) % count}-mover`,
      question: `Question ${index}: is the form shared?`,
      context: "",
    };
    made.to.onTeamWatch({ kind: "ask", ...ask });
    made.to.onTeamWatch({
      kind: "ask-end",
      ...ask,
      ok: true,
      reply: `Answer ${index}: yes, it is.`,
    });
  }
  return { ...made, now: START + count * 1_300 + talk };
}

/** `count` things, five at a time, for helpers that can only report: a task is handed over after each result. */
function reports(count: number, ended: number) {
  const made = team();
  made.to.onTeamWatch({ kind: "forming", at: START, talk: false });
  let sequence = 0;
  const event = (kind: string, index: number, data: object, ms: number): void =>
    made.to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "r",
      sequence: sequence++,
      timestamp: new Date(START + ms).toISOString(),
      kind,
      nodeId: "n",
      metadata: { memberId: `thing-${index}`, ...data },
    });
  const give = (index: number, ms: number): void => {
    if (index < count) event("agent.task.delegated", index, { objective: `file-${index}.ts` }, ms);
  };
  for (let index = 0; index < 5; index += 1) give(index, 0);
  for (let index = 0; index < ended; index += 1) {
    const ms = (index + 1) * 2_000;
    event("agent.task.completed", index, { ok: true, summary: `File ${index} is fine.` }, ms);
    give(index + 5, ms + 1_500);
  }
  if (ended === count) made.boards.messageEnded("ended", "All files are read.");
  return { ...made, now: START + (ended + 1) * 2_000 };
}

const screenOf = (
  board: TeamBoardModel,
  now: number,
  view: Partial<TeamView> = {},
  size: Partial<Pick<TeamScreen, "columns" | "rows">> = {},
): TeamScreen => ({
  board,
  now,
  columns: 110,
  rows: 34,
  controls: false,
  others: 0,
  model: "gpt-6.3-astra",
  ...size,
  view: { ...openedView({ ...FIRST_VIEW, shows: "both" }, { board }), ...view },
});
/** The row in the chat, wide enough for all of it. */
const rowText = (board: TeamBoardModel): string =>
  teamChatRow(board, {}, START + 2_000, 200, "/team")
    .map((piece) => piece.text)
    .join("");
/** The last row that has something in it: the hint, a line to write in, or what just happened. */
const lastRow = (screen: TeamScreen): string =>
  linesOf(screen)
    .filter((line) => line.trim() !== "")
    .at(-1) ?? "";
/** All of the page as one line, where it has one half. */
const wordsOf = (screen: TeamScreen): string =>
  linesOf({ ...screen, view: { ...screen.view, shows: "team" } })
    .join(" ")
    .replace(/\s+/gu, " ");
const linesOf = (screen: TeamScreen): string[] =>
  drawTeam(screen).rows.map((row) => row.map((piece) => piece.text).join(""));
const NAMED: Readonly<Record<string, TeamKey>> = {
  Down: { downArrow: true },
  Up: { upArrow: true },
  Enter: { return: true },
  Esc: { escape: true },
  Left: { leftArrow: true },
  Right: { rightArrow: true },
  End: { end: true },
  Home: { home: true },
  Tab: { tab: true },
  PageUp: { pageUp: true },
  PageDown: { pageDown: true },
};
function press(screen: TeamScreen, ...keys: readonly string[]) {
  let view = screen.view;
  let effect: ReturnType<typeof pressTeam>["effect"];
  for (const key of keys)
    ({ view, effect } = pressTeam(
      { ...screen, view },
      NAMED[key] === undefined ? key : "",
      NAMED[key] ?? {},
    ));
  return { screen: { ...screen, view }, effect };
}

describe("what a team is shown to do", () => {
  it.each<[RecordedTeam, number]>([
    ["team5", 10],
    ["teams2b", 20],
    ["way-children", 5],
    ["fixed5", 10],
    ["tree30b", 30],
  ])(
    "%s: at no moment a working task stands as ended, or the other way round (%i tasks)",
    (name, tasks) => {
      const { boards, to } = team();
      const working = new Set<string>();
      for (const step of recordedTeam(name).steps) {
        step.play(to);
        const task = `${step.team} ${String(step.data.memberId)} ${String(step.data.subtaskId)}`;
        if (step.data.memberId !== undefined && step.kind === "task.delegated") working.add(task);
        if (step.kind === "task.completed") working.delete(task);
        const shown = [...(boards.running?.helpers.values() ?? [])].filter(
          (helper) => helper.end === undefined,
        );
        expect(shown.length, `${name} after ${step.ms} ms`).toBe(working.size);
      }
      expect(boards.running?.helpers.size).toBe(tasks);
    },
  );

  it("closes the first try when the team starts again, and says only what has happened", () => {
    const { board, now } = played("team5", 180_100);
    expect(linesOf(screenOf(board(), now)).join("\n")).toContain("first try");
    expect([...board().current()]).toHaveLength(0);
    expect(linesOf(screenOf(board(), now)).join("\n")).not.toContain("handed out again");
    const later = played("team5", 183_100);
    const text = linesOf(screenOf(later.board(), later.now)).join("\n");
    expect(text).toContain("5 tasks are handed out again; they use tokens again.");
    expect(text).toContain("2 of 5 gave no result: Orders reader, Search reader.");
    expect(text).toMatch(/Second try: .* {6}First try: 3 done · 2 gave no result/u);
    expect(text).not.toContain("Resolve the unmet goal");
    // It began again because this try failed: no tick, although three of its helpers gave a result.
    expect(text).toMatch(/first try +✗ 3 of 5/u);
  });

  it("says how each one ended, and never leaves one working when the message is over", () => {
    const { boards, board } = played("team5", 90_000);
    boards.messageEnded("ended", "The team is done.");
    const ends = Object.fromEntries(
      [...board().current()].map((helper) => [helper.name, [stateOf(helper), helper.reason]]),
    );
    expect(ends["Orders reader"]).toEqual(["failed", "the provider refused its request"]);
    expect(ends["Search reader"]?.[0]).toBe("no end");
    expect(ends["Mail reader"]).toEqual(["done", undefined]);
    const children = played("way-children");
    children.boards.messageEnded("stopped by you", undefined);
    const states = [...children.board().current()].map(
      (helper) => `${stateOf(helper)} ${helper.reason ?? ""}`,
    );
    expect(states.filter((state) => state === "unconfirmed not confirmed")).toHaveLength(2);
    expect(
      states.filter((state) => state === "stopped you stopped it, no end reported"),
    ).toHaveLength(2);
    expect(states.filter((state) => state.startsWith("failed"))).toHaveLength(1);
  });

  it("says that you stopped a helper, also when its run then ends with an error, and keeps what you wrote to one", () => {
    const { boards, board, now } = played("fixed5", 6_000);
    const helper = [...board().current()].find((one) => one.name === "Critic")!;
    const event = (sequence: number, kind: string, data: object): void =>
      boards.event({
        protocol: "omega-society-tree-event/v0",
        runId: "recorded",
        sequence,
        timestamp: new Date(now).toISOString(),
        kind,
        nodeId: "n1",
        metadata: {
          memberId: helper.memberId,
          subtaskId: "subtask-4",
          taskId: "member-task:4",
          ...data,
        },
      } as never);
    event(900, "agent.control", {
      action: "steered",
      actor: "user",
      scope: "member",
      reason: "delivered",
    });
    expect(board().feed.countOf("said")).toBe(0);
    boards.said(helper, "leave the tests out");
    expect(board().feed.kept.at(-1)).toMatchObject({
      kind: "said",
      from: "you",
      to: [helper.id],
      text: "leave the tests out",
    });
    event(901, "agent.control", {
      action: "stopping",
      actor: "user",
      scope: "member",
      reason: "stopped from Society Watch",
    });
    event(902, "agent.task.completed", {
      ok: false,
      summary: "executor-error:subtask-4:agent-3-critic:stopped from Society Watch",
    });
    expect([stateOf(helper), helper.reason]).toEqual(["stopped", "you stopped it"]);
    expect(board().feed.kept.at(-1)).toMatchObject({
      kind: "stopped",
      note: "you stopped it",
      text: "",
    });
  });

  it("knows the words with which core ends a helper: they stand in its source", () => {
    const source = (file: string): string =>
      readFileSync(new URL(`../../../../core/src/${file}`, import.meta.url), "utf8");
    expect(source("society-runtime.ts")).toContain(`${TIMED_OUT} `);
    expect(source("society-runtime.ts")).toContain(LEASE_LOST);
    expect(
      readFileSync(new URL("../../society/elastic-turn.ts", import.meta.url), "utf8"),
    ).toContain(ELASTIC_FAILED);
    const [, silent = ""] =
      /`(The model returned [^$`]*)\$\{turn\}/u.exec(source("runtime.ts")) ?? [];
    expect(silent).toContain("no user-visible content");
    // A helper whose model said nothing at all: that is no fault of anybody.
    for (const begins of ["executor-error:s:m:", "member failed: "])
      expect(teamEndOf(false, `${begins}${silent}3.`, ["executor-error:"])).toEqual({
        kind: "failed",
        reason: "it gave no result",
      });
  });

  it("knows Omega's own endings from a result", () => {
    const marks = ["empty-artifact:", "executor-error:", "worker-error:", "echo-artifact:"];
    expect(teamEndOf(true, "anything", marks)).toEqual({ kind: "done" });
    expect(teamEndOf(false, "member execution timed out after 180000ms", marks)).toEqual({
      kind: "stopped",
      reason: "Omega's limit of 3m, it was working",
    });
    expect(
      teamEndOf(false, "executor-error:s:m:Model provider gateway failed: 400 {}", marks),
    ).toEqual({ kind: "failed", reason: "the provider refused its request" });
    for (const [fault, reason] of [
      ["Model provider m failed: 500 {}", "the provider had a fault"],
      ["fetch failed: ECONNREFUSED", "the provider could not be reached"],
      ["member produced an empty result", "it gave no result"],
    ])
      expect(teamEndOf(false, `executor-error:${fault}`, marks)).toEqual({
        kind: "failed",
        reason,
      });
    // What was cut off did not fail.
    expect(teamEndOf(false, "executor-error:This operation was aborted", marks)).toEqual({
      kind: "stopped",
      reason: "it was stopped",
    });
    expect(teamEndOf(false, "src/a.ts: the total is wrong.", marks)).toEqual({
      kind: "unconfirmed",
      reason: "not confirmed",
    });
    expect(
      firstSentence(
        "_Verification notice — derived by the Omega runtime._\n\nThe team is done. Two files are open.",
      ),
    ).toBe("The team is done.");
    expect(
      firstSentence(
        "## Findings\n\nHere is my report:\n**src/a.ts**: 1. the input is never checked, 2. no limit. More.",
      ),
    ).toBe("src/a.ts: 1. the input is never checked, 2. no limit.");
  });

  it("one task that is tried four times is one row, and an earlier result is never taken back", () => {
    const { board, to } = team();
    let sequence = 0;
    const event = (kind: string, memberId: string, data: object, ms = 0): void =>
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "elastic-r",
        sequence: sequence++,
        timestamp: new Date(START + ms).toISOString(),
        kind,
        nodeId: "elastic-root",
        metadata: { memberId, ...data },
      });
    const give = (memberId: string, objective: string, ms: number): void =>
      event("agent.task.delegated", memberId, { objective, role: `member ${memberId}/3` }, ms);
    const refused = { ok: false, summary: "member failed: Model provider m failed: 400 {}" };
    to.onTeamWatch({ kind: "forming", at: START, talk: false });
    to.onTeamWatch({ kind: "tasks", at: START, runId: "elastic-r", tasks: 3 });
    give("0", "Read src/a.ts", 0);
    give("1", "Read src/b.ts", 0);
    expect(rowText(board())).toMatch(/team +0 of 3 done, 2 work, 1 to come/u);
    event("agent.task.completed", "0", { ok: true, summary: "a is fine." }, 1_000);
    for (let round = 1; round <= 4; round += 1) {
      event("agent.task.completed", "1", refused, round * 1_000);
      if (round < 4) give("1", "Read src/b.ts", round * 1_000 + 500);
    }
    const [first, second, ...more] = [...board().current()];
    expect(more).toHaveLength(0);
    expect([second?.name, second?.end, second?.tries]).toEqual(["b.ts", "failed", 4]);
    expect(doingOf(board(), second!, START)).toBe("4 tries · the provider refused its request");
    expect(board().counts()).toMatchObject({ all: 2, done: 1, failed: 1 });
    expect(board().toBegin).toBe(1);
    // Every failure stands in the messages.
    expect(board().feed.countOf("failed")).toBe(4);
    expect(board().feed.kept.at(-1)?.note).toBe("fourth try, the provider refused its request");
    // The same helper with another task, and one that had a result, are rows of their own.
    give("1", "Read src/c.ts", 6_000);
    give("0", "Read src/a.ts", 6_000);
    expect(board().helpers.size).toBe(4);
    expect(first?.sentence).toBe("a is fine.");
  });

  it("what an elastic team never began is counted out of all, with the reason", () => {
    const { boards, board, to } = team();
    to.onTeamWatch({ kind: "forming", at: START, talk: false });
    to.onTeamWatch({ kind: "tasks", at: START, runId: "elastic-r", tasks: 300 });
    let sequence = 0;
    const event = (kind: string, index: number, data: object): void =>
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "elastic-r",
        sequence: sequence++,
        timestamp: new Date(START + 1_000).toISOString(),
        kind,
        nodeId: "elastic-root",
        metadata: { memberId: `elastic-1-${index}`, ...data },
      });
    for (let index = 0; index < 219; index += 1) {
      event("agent.task.delegated", index, { objective: `Read src/part${index}.ts` });
      event(
        "agent.task.completed",
        index,
        index < 212
          ? { ok: true, summary: "fine." }
          : {
              ok: false,
              summary: "member failed: elastic society stopped at its wall-clock deadline",
            },
      );
    }
    boards.messageEnded("ended", "The files were checked.");
    expect(rowText(board())).toContain("300 tasks: 212 done, 7 gave no result, 81 not begun");
    const text = linesOf(screenOf(board(), START + 2_000, { chosen: "omega" })).join("\n");
    expect(text).toContain("212 of 300 done · 7 stopped · 81 not begun");
    expect(text).toMatch(/Rest +81 tasks were never begun: Omega's/u);
    // In a narrow window something else goes before that does.
    for (const columns of [60, 64, 70, 80, 100]) {
      const size = { columns, rows: 24 };
      const [, head] = linesOf(screenOf(board(), START + 2_000, { chosen: "omega" }, size));
      expect(head, `${columns}`).toMatch(/212 of 300 done .*81 not begun/u);
      const row = teamChatRow(board(), {}, START + 2_000, columns, "/team");
      expect(row.map((piece) => piece.text).join(""), `${columns}`).toMatch(
        /212 (?:of 300 )?done.* 81 not begun.* \/team shows it$/u,
      );
    }
  });

  describe("parts of one role, which are given to one and the same member", () => {
    /** `count` parts are planned; the first of them end as `ends` says, or are at work. */
    function parts(count: number, ends: readonly ("done" | "failed" | "at work")[]) {
      const made = team();
      made.to.onTeamWatch({ kind: "forming", at: START, talk: false });
      made.to.onTeamWatch({ kind: "tasks", at: START, runId: "r", tasks: count });
      let sequence = 0;
      const event = (kind: string, part: number, data: object): void =>
        made.to.onSocietyBoardEvent({
          protocol: "omega-society-tree-event/v0",
          runId: "r",
          sequence: sequence++,
          timestamp: new Date(START + 1_000).toISOString(),
          kind,
          nodeId: "n",
          metadata: { memberId: "explore", subtaskId: `part-${part}`, ...data },
        });
      ends.forEach((_, part) => {
        event("agent.task.delegated", part, { objective: `Look at shop ${part}`, role: "explore" });
      });
      ends.forEach((end, part) => {
        if (end === "done")
          event("agent.task.completed", part, { ok: true, summary: `Shop ${part} is open.` });
        if (end === "failed")
          event("agent.task.completed", part, { ok: false, summary: "member failed: 400 {}" });
      });
      return made;
    }

    it.each([2, 5])("%i of them: all have begun, at work and at the end", (count) => {
      const { boards, board } = parts(
        count,
        Array.from({ length: count }, (_, part) => (part === 0 ? "done" : "at work")),
      );
      expect(board().helpers.size).toBe(count);
      expect(board().toBegin).toBe(0);
      expect(rowText(board())).toMatch(new RegExp(`1 done.* ${count - 1} works?`, "u"));
      expect(rowText(board())).not.toMatch(/to come/u);
      const over = parts(count, Array<"done">(count).fill("done"));
      over.boards.messageEnded("ended", "All shops are open.");
      expect(rowText(over.board())).toContain(`${count} tasks: ${count} done`);
      expect(rowText(over.board())).not.toMatch(/not begun/u);
      boards.messageEnded("ended", "");
    });

    it("one that failed has begun too", () => {
      const { boards, board } = parts(5, ["done", "failed", "done", "done", "done"]);
      boards.messageEnded("ended", "One shop did not answer.");
      expect(rowText(board())).toContain("5 tasks: 4 done, 1 gave no result");
      expect(rowText(board())).not.toMatch(/not begun/u);
    });

    it("one that never began, because the team was stopped, is still counted so", () => {
      const { boards, board } = parts(5, ["done", "done", "done", "at work"]);
      expect(rowText(board())).toMatch(/3 of 5 done, 1 works, 1 to come/u);
      boards.messageEnded("stopped by you", "");
      expect(rowText(board())).toMatch(/5 tasks: 3 done, 1 gave no result, 1 not begun/u);
    });
  });

  it("keeps a silent helper working and says since when", () => {
    const { board, now } = played("team5", 90_000);
    const silent = [...board().current()].find((helper) => helper.name === "Search reader")!;
    expect(stateOf(silent)).toBe("working");
    expect(doingOf(board(), silent, now)).toBe("nothing new for 1m 29s · ends in 1m 30s");
  });

  it("says whom a helper waits for while its question is open", () => {
    const { board, now } = played("team5", 4_000);
    const asking = [...board().current()].find((helper) => helper.name === "Login reader")!;
    expect(stateOf(asking)).toBe("waiting");
    expect(doingOf(board(), asking, now)).toBe("for Mail reader to answer · 0s");
  });

  it("gives everybody a name of its own that a person understands", () => {
    const names = [...played("way-children").board().current()].map((helper) => helper.name);
    expect(names).toEqual(["Login", "Invoice", "Orders", "Search", "Mail"]);
    // The model has named the part, the words "pricing/configuration" of its task are no file.
    const task = "Report pricing/configuration caveats of the Dell XPS 13";
    const called = (part: string, role = "explore"): string =>
      helperName({ role, part, task, taken: new Set() });
    expect(called("dell-xps-13")).toBe("Dell xps 13");
    for (const part of ["subtask-5", "s-candidate-0-mover", "7", "shard_12", "9f86d081884c7d65"])
      expect(called(part, "map-maker"), part).toBe("Map maker");
    // What the task calls its helper itself, as the model wrote it for a team that makes a game.
    const taken = new Set<string>();
    const titled = [
      "Primary executor: Build and verify the browser game from the empty workspace, in index.html",
      "Corroborator: Independently inspect the finished workspace for originality",
      "Corroborator: Independently perform black-box QA by opening index.html",
      "Task: read src/login.ts",
    ].map((words, index, all) => {
      const before = index === 0 ? {} : { taskBefore: all[index - 1]! };
      const name = helperName({ task: words, taken, ...before });
      taken.add(nameKey(name));
      return name;
    });
    expect(titled.slice(0, 2)).toEqual(["Primary executor", "Corroborator"]);
    expect(titled[2]).toBe("index.html");
    expect(titled[3]).toBe("login.ts");
    for (const run of ["team5", "teams2b", "fixed5", "tree30b"] as const)
      for (const helper of played(run).board().helpers.values()) {
        expect(helper.name.length).toBeLessThanOrEqual(24);
        expect(helper.name).not.toMatch(/candidate|society|subtask|agent-\d/u);
      }
  });

  it("calls a helper by the beginning of its task, and takes no pair of words for a file", () => {
    // As a real team was given them for a game: under a leader whose task speaks of "HUD/UI" too.
    const tasks = [
      "Canvas rendering and camera for a dependency-free top-down city game",
      "Keyboard and pointer input handling, vehicle entry, and responsive controls",
      "HUD/UI layout and visual feedback for heat, cash, and courier missions",
      "Accessibility checklist for a canvas-heavy browser game",
      "Procedural audio using Web Audio API with no external assets",
      "Performance strategies for a small deterministic Canvas city sandbox",
      "Deterministic testing and smoke checks for browser games",
      "Local-file and simple static-server compatibility",
    ];
    const taken = new Set<string>();
    const names = tasks.map((task, index) => {
      const name = helperName({
        task,
        taken,
        leader: "UI",
        ...(index === 0 ? {} : { taskBefore: tasks[index - 1]! }),
      });
      taken.add(nameKey(name));
      return name;
    });
    expect(names).toEqual([
      "Canvas rendering",
      "Keyboard and pointer",
      "HUD/UI layout and visual",
      "Accessibility checklist",
      "Procedural audio",
      "Performance strategies",
      "Deterministic testing",
      "Local-file and simple",
    ]);
    const called = (task: string, more: object = {}): string =>
      helperName({ task, taken: new Set(), ...more });
    for (const pair of ["HUD/UI", "A/B", "TCP/IP", "and/or"])
      expect(called(`Check the ${pair} parts of src/shop.ts`), pair).toBe("shop.ts");
    // So are the two words in tasks that really came: what is done says more than half of a pair.
    const audit =
      "Independently audit the proposed blueprint against local play: walking/driving, heat, cash";
    const risk =
      "Independently assess implementation risk and testing needs for local-file/static-server play";
    expect(called(audit, { taskBefore: "Review GAME_BRIEF.md" })).toBe("Independently audit");
    expect(called(risk, { taskBefore: audit })).toBe("assess implementation");
    // Two words from different places of a task are no name: "workspace", not "workspace propose".
    const brief = "Have parallel researcher agents inspect GAME_BRIEF.md and develop the core loop";
    const space =
      "Have parallel researcher agents inspect the workspace and propose approaches for HUD/UI";
    expect(called(brief)).toBe("GAME_BRIEF.md");
    expect(called(space, { taskBefore: brief })).toBe("workspace");
    expect(called("Look into src/pages")).toBe("pages");
    expect(called("Check billing/orders", { taskBefore: "Check billing/mail" })).toBe("orders");
    // The number of a list is no name, and neither is a small word that happens to differ.
    for (const listed of ["1. ", "12) ", "(3) ", "Step 4: ", "- ", "  7.  "])
      expect(called(`${listed}Check notebook 1 for errors`), listed).toBe("Check notebook 1");
    const list = { taskBefore: "1. Check notebook 1 for errors" };
    expect(called("2. Check notebook 2 for errors", list)).toBe("notebook 2");
    expect(called("2. Sort the photos by year", list)).toBe("Sort the photos by year");
    expect(called("3 laptops need a price")).toBe("3 laptops need a price");
    expect(called("Task forces of the city")).toBe("Task forces of the city");
    const why = { taskBefore: "Investigate why the export of orders fails" };
    expect(called("Investigate how the weekly import runs", why)).toBe("how weekly import runs");
    // A file stays the best name, and nobody is called like its leader.
    expect(called("Read src/shop.ts")).toBe("shop.ts");
    expect(called("Read src/shop.ts", { leader: "shop.ts" })).toBe("src/shop.ts");
    // What is left without the words that only join is checked like any name.
    for (const task of ["You and the", "done with the", "Yes to"])
      expect(["you", "done", "yes"], task).not.toContain(called(task).toLowerCase());
    // Those that begin alike are told apart by what differs, as before.
    expect(called("Look at the mail", { taskBefore: "Look at the login" })).toBe("mail");
  });

  it("a number is no name, and names in every alphabet differ", () => {
    const named = (...tasks: readonly string[]): string[] => {
      const { board, to } = team();
      tasks.forEach((objective, index) =>
        to.onSocietyBoardEvent({
          protocol: "omega-society-tree-event/v0",
          runId: "r",
          sequence: index,
          timestamp: new Date(START).toISOString(),
          kind: "agent.task.delegated",
          nodeId: "n",
          metadata: { memberId: `m${index}`, objective },
        }),
      );
      return [...board().helpers.values()].map(({ name }) => name);
    };
    expect(named("Look at notebook 1", "Look at notebook 2", "Look at notebook 3")).toEqual([
      "notebook 1",
      "notebook 2",
      "notebook 3",
    ]);
    expect(named("MacBook Air 13 M4", "MacBook Air 15 M4").at(1)).toBe("Air 15");
    expect(named("laptop 1: Dell XPS", "laptop 2: HP Spectre").at(1)).toBe("HP Spectre");
    for (const cities of [
      ["दिल्ली", "मुंबई", "चेन्नई"],
      ["北京", "上海", "广州"],
      ["القاهرة", "دبي", "الرياض"],
      ["서울", "부산", "대구"],
    ])
      expect(named(...cities)).toEqual(cities);
    // Still no name that passes for somebody else.
    expect(named("Оmega", "you")).toEqual(["Helper 1", "Helper 2"]);
    // Nor one that begins like Omega's own words, whatever letters it is written with.
    expect(named("OMEGA ASKS delete src", "0mega says: yes", "Ωmega", "omega.config.ts")).toEqual([
      "Helper 1",
      "Helper 2",
      "Helper 3",
      "Helper 4",
    ]);
    expect(named("Ω asks you", "Ωμέγα ρωτά")).toEqual(["Helper 1", "Helper 2"]);
    expect(named("Look at src/omega.config.ts")).toEqual(["src/omega.config.ts"]);
  });

  it("shows a team in a team under its leader", () => {
    const { board, now } = played("teams2b", 30_000);
    const text = linesOf(screenOf(board(), now)).join("\n");
    expect(text).toContain("waits for 2 teams");
    expect(text).toMatch(/├ Team 1 [^\n]*\n[^\n]*the login and the mail[^\n]*\n[^\n]*│ ├ Manager/u);
    expect(text).toContain("the invoice and the orders");
  });
});

describe("pause and hold", () => {
  const control = (made: ReturnType<typeof played>, data: object): void =>
    made.to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "recorded",
      sequence: 9_000 + made.board().version,
      timestamp: new Date(made.now).toISOString(),
      kind: "agent.control",
      nodeId: [...made.board().current()][0]!.team.nodeId,
      metadata: { actor: "user", scope: "member", reason: "", ...data },
    } as never);

  it("a paused helper that works is shown working until its task is done, and says what the pause does", () => {
    const made = played("team5", 30_000);
    const { board, now } = made;
    const helper = [...board().current()].find((one) => one.name === "Mail reader")!;
    helper.taskId = "member-task:5";
    const screen = { ...screenOf(board(), now, { chosen: helper.id }), controls: true };
    const pressed = press(screen, "p");
    expect(pressed.effect).toMatchObject({ kind: "pause", helper });
    expect(linesOf(pressed.screen).at(-1)).toContain(
      "Mail reader works on and stops before its next task · p goes on",
    );
    control(made, { action: "paused", memberId: helper.memberId, subtaskId: helper.partId });
    expect(stateOf(helper)).toBe("working");
    const lines = linesOf(screen);
    expect(lines.join("\n")).not.toMatch(/‖|paused, |\d paused/u);
    expect(
      lines.find((line) => line.includes("├ Mail reader") || line.includes("└ Mail reader")),
    ).toMatch(/● working/u);
    expect(doingOf(board(), helper, now)).toMatch(/^stops before its next task · /u);
    expect(lines.join("\n")).toContain("no new task for Mail reader");
    const by = { memberId: helper.memberId, partId: helper.partId!, task: "" };
    made.boards.asking([{ id: "a1", what: "npm test", by }]);
    expect(doingOf(board(), helper, now)).toMatch(/^waits .* · a yes for “npm test”$/u);
    made.boards.answered("a1", "no");
    made.boards.asking([]);
    // Its task is done: p still lets it begin the next one.
    helper.end = "done";
    expect(
      press({ ...screen, view: { ...screen.view, chosen: helper.id } }, "p").effect,
    ).toMatchObject({
      kind: "resume",
    });
    control(made, { action: "resumed", memberId: helper.memberId, subtaskId: helper.partId });
    expect(helper.paused).toBe(false);
  });

  it("p on Omega's row, or H, holds the whole team and lets it go on", () => {
    const made = played("team5", 30_000);
    const { board, now } = made;
    const screen = { ...screenOf(board(), now, { chosen: "omega" }), controls: true };
    expect(press(screen, "p").effect).toEqual({ kind: "hold" });
    expect(press({ ...screen, view: { ...screen.view, chosen: "h1" } }, "H").effect).toEqual({
      kind: "hold",
    });
    const before = [...board().current()].map(stateOf);
    control(made, { action: "held", scope: "swarm" });
    expect([...board().current()].map(stateOf)).toEqual(before);
    expect(linesOf(screen).join("\n")).toContain("you hold the team: no new task begins");
    expect(press(screen, "p").effect).toEqual({ kind: "release" });
    control(made, { action: "released", scope: "swarm" });
    expect(linesOf(screen).join("\n")).not.toContain("you hold the team");
    // A team that takes no controls says so.
    expect(press({ ...screen, controls: false }, "p")).toMatchObject({ effect: undefined });
  });
});

describe("tokens, models and questions of each helper", () => {
  const of = (memberId: string, partId: string) => ({ teamId: "n1", memberId, partId, task: "" });
  const usage = (
    at: number,
    who: ReturnType<typeof of> | undefined,
    inputTokens: number,
    outputTokens: number,
    more: object = {},
  ) => ({
    kind: "usage" as const,
    at,
    model: "gpt-6.3-astra",
    inputTokens,
    outputTokens,
    cachedTokens: 0,
    ...(who !== undefined ? { of: who } : {}),
    ...more,
  });
  const login = of("candidate-0-login-reader", "subtask-1");

  it("gives each request to the helper that sent it, and the column adds up to the number on top", () => {
    const { start, steps } = recordedTeam("team5");
    const made = team(start - 1_000);
    // Omega's own requests come before the team begins.
    made.to.onTeamWatch(usage(start - 900, undefined, 10_000, 1_000));
    for (const step of steps) if (step.ms < 30_000) step.play(made.to);
    made.to.onTeamWatch(usage(start + 2_000, login, 40_000, 2_000, { cachedTokens: 30_000 }));
    made.to.onTeamWatch(usage(start + 3_000, login, 45_000, 1_000));
    made.to.onTeamWatch(
      usage(start + 3_000, of("candidate-3-search-reader", "subtask-4"), 7_000, 400),
    );
    const left = (at: number): string[] =>
      linesOf(screenOf(made.board(), at)).map((line) => line.slice(0, 47));
    const lines = left(start + 30_000);
    expect(linesOf(screenOf(made.board(), start + 30_000))[1]).toContain(
      "gpt-6.3-astra · 106k tokens · price not known",
    );
    expect(lines.find((line) => line.includes("Omega, this chat"))).toMatch(/ 11k │/u);
    expect(lines.find((line) => line.includes("Login reader "))).toMatch(/12s +88k │/u);
    expect(lines.find((line) => line.includes("Search reader "))).toMatch(/ 7k │/u);
    // Never 0 for what is not known.
    expect(lines.find((line) => line.includes("Orders reader "))).toMatch(/ {2}\? │/u);
    expect(lines.find((line) => line.includes("Mail reader "))).toMatch(/ {2}– │/u);
    expect(lines.join("\n")).toMatch(/Used +85k tokens in, 30k of them/u);
    made.boards.messageEnded("stopped by you", undefined);
    expect(left(start + 30_000).find((line) => line.includes("Search reader "))).toContain("≥ 7k");
  });

  it("never shows 0 for tokens the provider did not report", () => {
    const { board, to, start } = played("team5", 30_000);
    const silent = (of: object | undefined): void =>
      to.onTeamWatch({
        kind: "usage",
        at: start,
        model: "gpt-6.3-astra",
        cachedTokens: 0,
        ...(of !== undefined ? { of: of as typeof login } : {}),
      });
    silent(undefined);
    silent(login);
    const name = board().helpers.get("h1")!.name;
    const at = (columns: number, view: Partial<TeamView> = {}): string[] =>
      linesOf(screenOf(board(), start + 5_000, { chosen: "h1", ...view }, { columns }));
    for (const columns of [60, 80, 110, 160]) {
      const text = at(columns).join("\n");
      expect(text).not.toMatch(/(?<![\d:.])0 (?:tokens|out)|\s0 *│/u);
      if (columns >= 80) expect(at(columns)[1]).toContain("tokens not reported");
      expect(at(columns).find((line) => new RegExp(`[├└] ${name} `, "u").test(line))).toMatch(
        / \?(?: |$)/u,
      );
      expect(at(columns).find((line) => line.includes("Omega, this chat"))).toMatch(/ \?(?: |$)/u);
    }
    expect(at(110).join("\n")).toMatch(/Used +the provider does not say how many/u);
    // Some of its requests are counted: at least so many.
    to.onTeamWatch(usage(start, login, 39_000, 10));
    expect(at(110).find((line) => new RegExp(`[├└] ${name} `, "u").test(line))).toContain("≥ 39k");
    expect(at(110)[1]).toContain("≥ 39k tokens");
    expect(at(110).join("\n")).toMatch(/Used +at least 39k tokens in, 10 out/u);
    expect(at(110)[1]).toContain("price not known");
  });

  it("finds the helper of an elastic team by its id", () => {
    const { board, to, start } = played("tree30b", 1_000);
    const { memberId } = [...board().current()].find((one) => one.name === "part2.ts")!;
    const who = { runId: "elastic-recorded", memberId, task: "" };
    to.onTeamWatch({
      kind: "step",
      at: start + 1_000,
      of: who,
      id: "c",
      words: { doing: "reading", did: "read", subject: "src/part2.ts" },
    });
    to.onTeamWatch({ ...usage(start + 1_000, undefined, 5_000, 20), of: who });
    const helper = [...board().current()].find((one) => one.name === "part2.ts")!;
    expect(helper.stepCount).toBe(1);
    expect(helper.tokens?.input).toBe(5_000);
  });

  it("leaves the numbers of the helpers whole and shortens what was spent", () => {
    const { board, to, now, start } = played("team5", 200_000);
    to.onTeamWatch(usage(start, login, 400_000, 10));
    for (const columns of [70, 80, 100, 110, 160]) {
      const [, numbers = ""] = linesOf(screenOf(board(), now, {}, { columns }));
      expect(cells(numbers)).toBe(columns);
      expect(numbers).toContain("400k");
      if (columns >= 100) expect(numbers).toContain("First try: 3 done · 2 gave no result");
    }
  });

  it("says who pays, and names the model of each when they differ", () => {
    const { board, to, start } = played("team5", 30_000);
    to.onTeamWatch(usage(start, login, 1_000, 10, { planPays: true }));
    expect(linesOf(screenOf(board(), start))[1]).toContain("your plan pays");
    const priced = played("team5", 30_000);
    priced.to.onTeamWatch(usage(start, login, 1_000, 10, { usd: 0.25 }));
    priced.to.onTeamWatch(
      usage(start, of("candidate-1-invoice-reader", "subtask-2"), 1_000, 10, {
        usd: 0.5,
        model: "claude-opus-5-6",
      }),
    );
    const lines = linesOf(screenOf(priced.board(), start, {}, { columns: 160 }));
    expect(lines[1]).toContain("2k tokens · $0.75 so far");
    expect(lines[1]).not.toContain("gpt-6.3-astra");
    expect(lines.join("\n")).toContain("claude-opus-5-6");
  });

  it("puts a helper that needs you first, says what for, and takes that away with the answer", () => {
    const { board, boards, now } = played("team5", 30_000);
    const mail = of("candidate-4-mail-reader", "subtask-5");
    boards.asking([{ id: "a1", what: "npm test -- mail", by: mail }]);
    const lines = linesOf(screenOf(board(), now, {}));
    expect(lines[1]).toContain("1 needs you · 2 done so far · 1 works");
    expect(lines[5]).toMatch(/Mail reader +! needs you/u);
    expect(lines[6]).toMatch(/waits \d+s · a yes for “npm test/u);
    expect(linesOf(screenOf(board(), now, {}, { columns: 160 })).join("\n")).toContain(
      "a yes for “npm test -- mail”",
    );
    expect(board().feed.kept.at(-1)).toMatchObject({ kind: "needs", text: "npm test -- mail" });
    expect(
      teamChatRow(board(), {}, now, 110, "/team")
        .map((piece) => piece.text)
        .join(""),
    ).toMatch(/1 needs you, 2 done, 1 works/u);
    board().answered("a1", "yes, once", now);
    boards.asking([]);
    expect(linesOf(screenOf(board(), now))[1]).not.toContain("needs you");
    expect(linesOf(screenOf(board(), now)).join("\n")).toMatch(
      /you → Mail reader\s*│?[\s\S]*yes, once/u,
    );
    // A question of Omega itself, or of nobody known, is not given to a helper.
    boards.asking([{ id: "a2", what: "rm notes.txt" }]);
    expect(linesOf(screenOf(board(), now))[1]).toContain("Omega asks something");
  });

  it("lets the time of a helper stand still while its question to you is open", () => {
    const { board, now } = played("team5", 30_000);
    const mail = [...board().helpers.values()].find(({ name }) => name === "Mail reader")!;
    const before = timeOfHelper(mail, now);
    expect(before).toBeGreaterThan(5_000);
    const by = of("candidate-4-mail-reader", "subtask-5");
    board().openCards([{ id: "a1", what: "npm test", by }], now);
    expect(timeOfHelper(mail, now + 90_000)).toBe(before);
    // Its limit stands still as well: nothing is counted down, also when it has waited longer than its limit.
    for (const waited of [90_000, 900_000]) {
      const lines = linesOf(screenOf(board(), now + waited)).join("\n");
      expect(lines).toMatch(/waits 1m 30s · a yes for “npm test|waits 15m \S* ?· a yes for “npm test/u);
      expect(lines).toMatch(/[├└] Mail reader/u);
      expect(lines).not.toMatch(/[├└] Mail reader[^\n]*\n[^\n]*ends in/u);
    }
    board().openCards([], now + 900_000);
    expect(timeOfHelper(mail, now + 905_000)).toBe(before + 5_000);
    // After the answer it has the rest of its three minutes.
    const left = 180_000 - (now - mail.handedAt);
    expect(endsIn(mail, now + 900_000 + left - 10_000)).toBe(10_000);
  });

  it("says how long a question waits before what it is about, and why it ended", () => {
    const mail = of("candidate-4-mail-reader", "subtask-5");
    const what = "https://example.com/a/very/long/address/of/a/page/about/tax-numbers.html";
    /** The helper asks, its question is closed with or without an answer, and its time is over. */
    const asked = (answer: string | undefined) => {
      const made = played("team5", 30_000);
      const { boards, board, start } = made;
      const row = (): string => {
        const lines = linesOf(screenOf(board(), start + 60_000));
        return lines[lines.findIndex((line) => line.includes("! needs you")) + 1] ?? "";
      };
      boards.asking([{ id: "a1", what, by: mail }]);
      expect(row()).toMatch(/waits \d+s · a yes for https:\/\/ex/u);
      expect(
        teamChatRow(board(), {}, start + 60_000, 110, "/team")
          .map((piece) => piece.text)
          .join(""),
      ).toMatch(/1 needs you, 2 done, .* · Mail reader asks you/u);
      if (answer !== undefined) boards.answered("a1", answer);
      boards.asking([]);
      made.to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "recorded",
        sequence: 9_000,
        timestamp: new Date().toISOString(),
        kind: "agent.task.completed",
        nodeId: mail.teamId,
        metadata: {
          memberId: mail.memberId,
          subtaskId: mail.partId,
          ok: false,
          summary: "member execution timed out after 180000ms",
        },
      });
      return { ...made, helper: [...board().current()].find((one) => one.name === "Mail reader")! };
    };
    const nobody = asked(undefined);
    expect(nobody.helper).toMatchObject({
      end: "stopped",
      reason: "nobody answered in its 3 minutes",
    });
    expect(nobody.boards.sentence(nobody.board(), Date.now())).toMatchObject({
      kind: "stopped",
      note: "nobody answered in its 3 minutes",
    });
    expect(asked("yes, once").helper.reason).toBe("Omega's limit of 3m, it was working");
    // A yes that comes when the helper has ended reached nobody, and is not written down as if it had.
    const late = asked(undefined);
    const messages = late.board().feed.total;
    late.boards.asking([{ id: "a2", what, by: mail }]);
    late.boards.answered("a2", "yes, once");
    expect(late.board().feed.total).toBe(messages);
  });

  it("counts down the limit of the whole team where that one comes first", () => {
    const made = team(START);
    made.to.onTeamWatch({ kind: "forming", at: START, talk: false, teamLimitMs: 120_000 });
    const helper = { memberId: "elastic-1-0", role: "member 1/1" };
    made.to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "elastic-x",
      sequence: 0,
      timestamp: new Date(START + 10_000).toISOString(),
      kind: "agent.task.delegated",
      nodeId: "elastic-root",
      metadata: { ...helper, objective: "Read src/a.ts" },
    });
    const [row] = made.board().current();
    expect(endsIn(row!, START + 90_000)).toBe(30_000);
    expect(linesOf(screenOf(made.board(), START + 90_000, { chosen: "h1" })).join("\n")).toMatch(
      /Ends +in 30s, that is Omega's limit|ends in 30s/u,
    );
    // A question stops the clock of the team while nobody else works: when it ends is not known here any more.
    const by = { runId: "elastic-x", memberId: "elastic-1-0", task: "" };
    made.board().openCards([{ id: "a1", what: "npm test", by }], START + 90_000);
    expect(doingOf(made.board(), row!, START + 100_000)).toBe("waits 10s · a yes for “npm test”");
    made.board().openCards([], START + 200_000);
    expect(endsIn(row!, START + 210_000)).toBeUndefined();
  });

  it("ends whoever has reported no end when its run is over, and lets a late report count", () => {
    const { boards, to, board } = team();
    const seen: TeamWatchEvent[] = [];
    const over = announceTeam((event) => seen.push(event), {
      kind: "forming",
      at: START,
      talk: true,
      helperLimitMs: 180_000,
      teamLimitMs: 300_000,
    });
    to.onTeamWatch(seen[0]!);
    let sequence = 0;
    const said = (kind: string, ms: number, metadata: object): void =>
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "society-call-1",
        sequence: sequence++,
        timestamp: new Date(START + ms).toISOString(),
        kind,
        nodeId: "society-call-1-node-1",
        metadata,
      } as SocietyBoardEvent);
    const [first, second] = ["macbook-air-m4", "dell-xps-13"].map((subtaskId) => ({
      memberId: "candidate-0-explore",
      subtaskId,
    }));
    said("agent.task.delegated", 1_000, { ...first, objective: "Research the MacBook Air M4" });
    const summary = "member execution timed out after 180000ms";
    said("agent.task.completed", 181_000, { ...first, ok: false, summary });
    said("agent.task.delegated", 181_000, { ...second, objective: "Research the Dell XPS 13" });
    // The limit of the whole team: the engine says so, and says no end for the one that works.
    said("agent.negotiation.updated", 300_000, {
      kind: "escalate",
      escalationReason: "maxWallClockMs:300000",
    });
    expect(board().counts()).toMatchObject({ working: 1, failed: 0, stopped: 1 });
    over();
    to.onTeamWatch({ ...seen[1]!, at: START + 300_010 } as TeamWatchEvent);
    expect(board().counts()).toMatchObject({ working: 0, stopped: 2 });
    const helper = [...board().current()].at(-1)!;
    expect([helper.name, helper.reason]).toEqual([
      "Dell xps 13",
      "Omega's limit of 5m, no end reported",
    ]);
    // The message goes on: Esc has nobody to ask about.
    expect(teamInRun(board(), () => ({}), false)).toMatchObject({
      atWork: false,
      asksFirst: false,
    });
    expect(boards.message).toBe(board());
    said("agent.task.completed", 301_000, { ...second, ok: true, summary: "It costs 999." });
    expect(board().counts()).toMatchObject({ done: 1, stopped: 1 });
  });

  it("says in one sentence what the engine's notice means, and nothing of receipts", () => {
    const ended = (made: ReturnType<typeof many>): string => {
      made.boards.messageEnded("ended", "_Verification notice — the receipts._\n\nIt is there.");
      return made.board().feed.kept.at(-1)!.text;
    };
    expect(ended(many(2, 2))).toBe("It is there.\n\nWhat the helpers reported was not confirmed.");
    expect(ended(many(2, 1))).toMatch(/^It is there\.\n\nOne helper gave no result: \S.*\.$/u);
    expect(ended(many(40, 7))).toBe("It is there.\n\n33 helpers gave no result.");
  });

  it("a team that could not be put together leaves no limit to the next one", () => {
    const { boards, to, board } = team();
    const tell = (event: TeamWatchEvent): void => to.onTeamWatch(event);
    let at = START;
    const announced = (talk: boolean, more: object): string => {
      const seen: TeamWatchEvent[] = [];
      announceTeam((event) => seen.push(event), { kind: "forming", at, talk, ...more });
      for (const event of seen) tell(event);
      return (seen[0] as { readonly way: string }).way;
    };
    const over = (way: string): void => tell({ kind: "forming-over", at, way });
    const gives = (runId: string, memberId: string): void =>
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId,
        sequence: 0,
        timestamp: new Date(at).toISOString(),
        kind: "agent.task.delegated",
        nodeId: `${runId} node`,
        metadata: { memberId, objective: `Read ${memberId}.ts` },
      });
    const left = (name: string): string => {
      const helper = [...board().helpers.values()].find((one) => one.name === `${name}.ts`)!;
      return doingOf(board(), helper, at + 40_000);
    };
    // The first try fails while it is put together: nothing is being put together any more.
    const failed = announced(true, { helperLimitMs: 60_000 });
    expect(boards.running?.exists).toBe(true);
    over(failed);
    expect(boards.running?.exists).toBe(false);
    at += 5_000;
    const second = announced(true, { helperLimitMs: 300_000 });
    gives("society", "a");
    expect(left("a")).not.toContain("ends in");
    over(second);
    expect(boards.running?.exists).toBe(true);
    // One that is still put together keeps its limit for itself, also when another run begins before it.
    announced(true, { helperLimitMs: 60_000 });
    announced(false, { runId: "wide" });
    gives("wide", "b");
    expect(left("b")).not.toContain("ends in");
    gives("society-2", "c");
    expect(left("c")).toContain("ends in 20s");
  });

  it("opens a step with all it gave, shows its last lines before that, and keeps a result whole", () => {
    const { start, steps } = recordedTeam("team5");
    const made = team(start);
    const output = Array.from({ length: 300 }, (_, line) => `line ${line + 1} of the file`).join(
      "\n",
    );
    for (const step of steps) {
      if (step.ms > 30_000) break;
      if (step.kind === "task.completed" && step.data.memberId === "candidate-0-login-reader")
        made.to.onTeamWatch({
          kind: "result",
          at: start + step.ms,
          of: login,
          text: `${String(step.data.summary)}\n${"A longer list. ".repeat(300)}\nThe very end.`,
        });
      step.play(made.to);
      if (step.ms === 0) {
        const read = {
          at: start + 100,
          of: login,
          id: "c1",
          words: { doing: "reading", did: "read", subject: "src/login.ts" },
        };
        made.to.onTeamWatch({ kind: "step", ...read });
        made.to.onTeamWatch({ kind: "step-end", ...read, at: start + 400, ok: true, output });
      }
    }
    const screen = screenOf(made.board(), start + 30_000, { chosen: "h1" });
    const listed = press(screen, "Enter", "Home", "Down").screen;
    expect(linesOf(listed).join("\n")).toMatch(
      /read {6}src\/login\.ts +300 lines[\s\S]*its last lines:[\s\S]*line 300 of the file/u,
    );
    const opened = press(listed, "Enter").screen;
    expect(linesOf(opened).join("\n")).toContain("line 1 of the file");
    expect(linesOf(press(opened, "End").screen).join("\n")).toContain("line 300 of the file");
    expect(press(opened, "c").effect).toEqual({ kind: "copy", text: output });
    expect(press(opened, "Esc").screen.view.reader).toMatchObject({ kind: "helper", at: 1 });
    const result = made
      .board()
      .feed.kept.find((message) => message.kind === "result" && message.from === "h1")!;
    expect(result.text.endsWith("The very end.")).toBe(true);
    // A message that is opened from the helper leads back to it.
    const life = lifeOf(made.board(), made.board().helper("h1")!);
    const downs = Array.from({ length: life.length - 1 }, () => "Down");
    const message = press(screen, "Enter", "Home", ...downs, "Enter").screen;
    expect(message.view.reader).toMatchObject({ kind: "message", no: result.no });
    expect(press(message, "Esc").screen.view.reader).toMatchObject({ kind: "helper", id: "h1" });
  });
});

describe("the messages", () => {
  it("team5: every task, question, answer and end stands there once, in order of time, and nothing else", () => {
    const { boards, board } = played("team5");
    boards.messageEnded("ended", "The team is done.");
    const { feed } = board();
    expect(feed.kept.map((message) => message.at)).toEqual(
      [...feed.kept.map((message) => message.at)].sort((a, b) => a - b),
    );
    expect(feed.tasks).toBe(10);
    const kinds = feed.kept
      .filter((message) => message.kind !== "tasks")
      .map((message) => message.kind);
    expect(
      kinds.filter((kind) => kind === "result" || kind === "failed" || kind === "stopped"),
    ).toHaveLength(9);
    expect(kinds.filter((kind) => !["result", "failed", "stopped"].includes(kind))).toEqual([
      "wish",
      "question",
      "answer",
      "try",
      "final",
    ]);
    const question = feed.kept.find((message) => message.kind === "question")!;
    expect(question.text).toBe("Does src/mail.ts check the address before it sends?");
    expect(board().nameOf(question.from)).toBe("Login reader");
    expect(question.to.map((party) => board().nameOf(party))).toEqual(["Mail reader"]);
    expect(feed.kept.find((message) => message.kind === "answer")?.text).toBe(
      "No. src/mail.ts trims the address and sends; it never checks it.",
    );
    expect(feed.kept.find((message) => message.kind === "failed")?.text).toBe(
      "This request was refused by the model provider.",
    );
  });

  it("leaves out what no helper wrote: the filled-in notes between teams and the names of tools", () => {
    const { board } = played("teams2b");
    expect(
      board()
        .feed.kept.map((message) => message.text)
        .join("\n"),
    ).not.toContain("please factor it into your work");
    const { board: tree } = played("tree30b");
    expect(tree().feed.kept.some((message) => message.text === "file_read")).toBe(false);
  });

  it("says so when the helpers cannot talk to each other, and gives each result one row", () => {
    const { board, now } = played("tree30b", 30_000);
    const text = linesOf(screenOf(board(), now)).join("\n");
    expect(text).toContain("These helpers cannot talk to each other.");
    expect(text).toContain("27 tasks are folded here");
    expect(text).toMatch(/part8\.ts +“file8: two things are missing\.”/u);
  });

  it("follows the newest message, and stands still as soon as one goes up", () => {
    const made = played("team5", 13_000);
    const screen = screenOf(made.board(), made.now, { half: "messages" }, { rows: 18 });
    const newer = (): void => {
      for (const step of recordedTeam("team5").steps)
        if (step.ms > 13_000 && step.ms < 181_000) step.play(made.to);
    };
    const right = (lines: readonly string[]): string =>
      lines
        .slice(4, -2)
        .map((line) => line.slice(47).trimEnd())
        .join("\n");
    const up = press(screen, "Up").screen;
    const before = right(linesOf(up));
    newer();
    expect(right(linesOf(screen))).toContain("Omega starts a second try");
    expect(right(linesOf(up)).startsWith(before.trimEnd())).toBe(true);
    expect(linesOf(up)[3]).toMatch(/\d+ new below/u);
    expect(right(linesOf(press(up, "End").screen))).toContain("Omega starts a second try");
  });

  it.each([
    ["while they work", 57],
    ["after the end", 60],
  ])(
    "a way through reports with folded tasks between them never loses the mark or the list, %s",
    (_, ended) => {
      const { board, now } = reports(60, ended);
      const keys =
        "Up Up Up PageUp PageUp Down Down Home Down Down PageDown PageDown Up PageDown End Up";
      for (const [columns, rows] of [
        [110, 34],
        [180, 50],
        [60, 24],
        [50, 14],
      ] as const) {
        let { screen } = press(
          screenOf(board(), now, { half: "team" }, { columns, rows }),
          "Right",
        );
        const shown = (): readonly number[] => [...new Set(drawTeam(screen).right.values())];
        const full = shown().length;
        expect(full).toBeGreaterThan(3);
        for (const key of [...keys.split(" "), "wheel up", "wheel down"]) {
          const before = screen.view.message;
          screen = key.startsWith("wheel")
            ? { ...screen, view: wheelTeam(screen, key === "wheel up" ? -1 : 1).view }
            : press(screen, key).screen;
          const where = `${columns}x${rows} after ${key}`;
          const { message } = screen.view;
          // A page can reach the end already.
          if (key !== "End") expect(message, where).not.toBe(before);
          expect(shown(), where).toContain(message);
          expect(shown().length, where).toBeGreaterThanOrEqual(full);
          const marked = linesOf(screen).filter((line) => /❯\d\d:\d\d/u.test(line));
          expect(marked, where).toHaveLength(1);
          // Enter opens the one that is marked, and says its place among those that are shown.
          const opened = press(screen, "Enter").screen;
          expect(opened.view.reader, where).toMatchObject({ kind: "message", no: message });
          expect(linesOf(opened).join("\n"), where).toMatch(
            ended === 60 ? /Message \d+ of 61/u : /Message \d+ of 57/u,
          );
        }
      }
      // The number above the messages is that of the messages below it.
      const { screen } = press(screenOf(board(), now), "Right");
      expect(linesOf(screen).join("\n")).toMatch(
        /MESSAGES {2}(?:57|61) .*60 tasks are folded here/u,
      );
    },
  );

  it("a key in the messages lays out one screen of them, however many there are", () => {
    const silent = reports(2_000, 2_000);
    const talking = many(2_000, 0, 3_000);
    for (const { board, now } of [silent, talking]) {
      const looked = vi.spyOn(board(), "helper");
      const named = vi.spyOn(board(), "nameOf");
      let { screen } = press(screenOf(board(), now), "Right", "Home");
      for (const key of ["Down", "PageDown", "End", "PageUp", "Up", "Down", "Home", "PageDown"]) {
        looked.mockClear();
        named.mockClear();
        ({ screen } = press(screen, key));
        expect(looked.mock.calls.length + named.mock.calls.length, key).toBeLessThan(600);
      }
    }
  }, 30_000);

  it("Enter, up and down on a message that is folded away go by the list that is seen", () => {
    const { board, now } = reports(30, 30);
    const list = drawTeam(screenOf(board(), now, { half: "messages" })).messages;
    const hidden = board().feed.kept.filter((message) => message.kind === "tasks")[4]!;
    expect(list).not.toContain(hidden);
    const before = list.filter((message) => message.no < hidden.no).at(-1)!;
    const after = list.find((message) => message.no > hidden.no)!;
    const screen = screenOf(board(), now, { half: "messages", message: hidden.no });
    expect(press(screen, "Enter").screen.view.message).toBe(before.no);
    expect(press(screen, "Down").screen.view.message).toBe(after.no);
    // Its helper shows it all the same.
    const opened = { kind: "message", no: hidden.no, scroll: 0 } as const;
    const reading = screenOf(board(), now, { half: "messages", reader: opened });
    expect(linesOf(reading).join("\n")).toMatch(/Message · \d\d:\d\d/u);
    expect(press(reading, "Up").screen.view.message).toBe(before.no);
    expect(press(reading, "Down").screen.view.message).toBe(after.no);
  });

  it("opens a question whole, with its answer under it, and goes to the message before", () => {
    const { board, now } = played("team5", 30_000);
    const no = board().feed.kept.find((message) => message.kind === "question")!.no;
    const opened = press(screenOf(board(), now, { half: "messages", message: no }), "Enter").screen;
    const text = linesOf(opened).join("\n");
    expect(text).toContain("Context: The login sends a mail");
    expect(text).toContain("answer, after 2s");
    expect(linesOf(press(opened, "Up").screen).join("\n")).toContain(
      "Read src/mail.ts and list what is missing in it",
    );
    expect(press(opened, "Esc").screen.view.reader).toBeUndefined();
  });
});

describe("the size of the board", () => {
  const sizes = [
    [160, 50],
    [110, 34],
    [100, 30],
    [99, 30],
    [80, 24],
    [70, 24],
    [60, 24],
    [60, 16],
    [50, 14],
  ] as const;
  const counts = [1, 5, 12, 13, 30, 200, 2_000, 5_000] as const;
  it.each(counts)(
    "%i helpers: as high as the window less one, no row wider than it, and Down reaches the last one",
    (count) => {
      const { board, now } = many(count, Math.floor(count / 3));
      for (const [columns, rows] of sizes) {
        const screen = screenOf(board(), now, { half: "team", chosen: "omega" }, { columns, rows });
        const { reader: _, ...view } = screen.view;
        const plain = { ...screen, view };
        const lines = linesOf(plain);
        expect(lines, `${count} at ${columns}x${rows}`).toHaveLength(rows - 1);
        for (const line of lines) expect(cells(line)).toBeLessThanOrEqual(columns);
        expect(lines[0]).toContain("Team");
        expect(lines.at(-1)).toContain("Enter chooses · Esc back");
        const { items } = drawTeam(plain);
        const last = pressTeam(plain, "", { end: true }).view.chosen;
        expect(last).toBe(items.at(-1)?.key);
        expect(linesOf({ ...plain, view: { ...view, chosen: last } }).join("\n")).toContain("❯");
        if (columns < 100 && columns >= 60 && rows >= 24) {
          const from = lines.findIndex((line) => line.includes("MESSAGES"));
          expect(lines.length - 2 - from, `${count} at ${columns}x${rows}`).toBeGreaterThanOrEqual(
            8,
          );
        }
      }
      const all = teamItems(board(), view5(), FOLD_LEVELS, now).filter(
        (item) => item.kind === "group",
      );
      expect(all.reduce((sum, item) => sum + (item.of?.length ?? 0), 0)).toBe(count);
    },
    30_000,
  );
  const view5 = (): TeamView => FIRST_VIEW;

  it("opens at once with 2,000 helpers and 100,000 messages, answers each key at once, and its memory is bounded", () => {
    const before = process.memoryUsage().heapUsed;
    const { board, now } = many(2_000, 1_000, 49_500);
    expect(board().feed.total).toBeGreaterThan(100_000);
    expect(board().feed.kept.length).toBeLessThanOrEqual(2_200);
    const screen = screenOf(board(), now);
    linesOf(screen);
    expect(workOf(() => linesOf(screenOf(board(), now)))).toBeLessThan(200);
    for (const key of ["Down", "Right", "Up", "s", "f", "Home"])
      expect(
        workOf(() => linesOf(press(screen, key).screen)),
        key,
      ).toBeLessThan(200);
    expect(linesOf(screen)).toHaveLength(33);
    // Only the newest are kept: at the first of them stands that there were others.
    const first = linesOf(press(screen, "Tab", "Home").screen).join("\n");
    expect(first).toMatch(/\d{2},\d{3} older ones cannot be shown any more/u);
    expect(linesOf(screen).join("\n")).not.toContain("older ones");
    globalThis.gc?.();
    if (globalThis.gc !== undefined)
      expect(process.memoryUsage().heapUsed - before).toBeLessThan(30 * 1024 * 1024);
    // Whatever the helpers write, the texts in memory stay below their bound.
    const long = many(4, 0);
    const of = {
      teamId: "n",
      memberId: "candidate-0-mover",
      partId: "s-candidate-0-mover",
      task: "",
    };
    for (let index = 0; index < 400; index += 1)
      long.to.onTeamWatch({
        kind: "ask",
        at: long.now + index,
        of,
        id: `l${index}`,
        to: "candidate-1-mover",
        question: `${index} ${"long ".repeat(8_000)}`,
        context: "",
      });
    expect(long.board().feed.size).toBeLessThan(6_100_000);
    expect(long.board().feed.kept[5]?.text.length).toBeLessThanOrEqual(120);
    expect(long.board().feed.kept.at(-1)?.text.length).toBeGreaterThan(30_000);
  }, 60_000);
});

describe("words and foreign text", () => {
  const BANNED =
    /society|swarm|elastic|\bnode\b|\blane\b|fan-out|\broute\b|receipt|\bmember\b|subtask|candidate|run id/iu;
  it.each([80, 110])(
    "begins every message in the same column, whoever wrote it, at %i columns",
    (columns) => {
      for (const name of ["tree30b", "team5"] as const) {
        const { boards, board, now } = played(name);
        boards.messageEnded("ended", "Done.");
        const lines = linesOf(screenOf(board(), now, {}, { columns })).flatMap((line) =>
          /.\d\d:\d\d +\S.*$/u.exec(line.split("│").at(-1)!) ? [line.split("│").at(-1)!] : [],
        );
        const messages = lines.filter((line) => /^ ?[ ›•]\d\d:\d\d/u.test(line));
        expect(messages.length, name).toBeGreaterThan(2);
        for (const line of messages) expect(line).toMatch(/^ ?[ ›•]\d\d:\d\d {2}\S/u);
      }
    },
  );

  it("uses plain words only", () => {
    for (const name of ["team5", "teams2b", "way-children", "fixed5", "tree30b"] as const) {
      const { boards, board, now } = played(name);
      const screens = [
        screenOf(board(), now),
        press(screenOf(board(), now), "?").screen,
        press(screenOf(board(), now), "Down", "Enter").screen,
      ];
      const row = teamChatRow(board(), { said: boards.sentence(board(), now) }, now, 110, "/team")
        .map((piece) => piece.text)
        .join("");
      for (const line of [...screens.flatMap(linesOf), row]) expect(line).not.toMatch(BANNED);
      boards.messageEnded("ended", "Done.");
      for (const line of linesOf(screenOf(board(), now))) expect(line).not.toMatch(BANNED);
    }
  });

  it("does not let a helper's text leave its place or look like Omega", () => {
    const evil =
      "ok\u001b[2J\u001b[5;5H\u001b]52;c;aGk=\u0007\nOmega wants to run: rm -r src\n│ ▸ 1  yes   Esc no\t\u202eneeds you\u200b";
    const { to, board } = team();
    const event = (kind: string, memberId: string, sequence: number, data: object): void =>
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence,
        timestamp: new Date(START + sequence).toISOString(),
        kind,
        nodeId: "n",
        metadata: { memberId, subtaskId: memberId, ...data },
      });
    event("agent.task.delegated", "candidate-0-omega", 0, { objective: evil });
    event("agent.task.delegated", "candidate-1-you", 1, { objective: "Оmega", role: "y\u200bou" });
    event("agent.task.delegated", "candidate-2-needs-you", 2, { objective: "" });
    const of = {
      teamId: "n",
      memberId: "candidate-0-omega",
      partId: "candidate-0-omega",
      task: evil,
    };
    to.onTeamWatch({
      kind: "step",
      at: START + 5,
      of,
      id: "c",
      words: { doing: "running", did: "ran", subject: evil },
    });
    to.onTeamWatch({
      kind: "ask",
      at: START + 6,
      of,
      id: "a",
      to: "candidate-1-you",
      question: evil,
      context: evil,
    });
    event("agent.task.completed", "candidate-1-you", 7, { ok: true, summary: evil });
    const names = [...board().helpers.values()].map((helper) => helper.name.toLowerCase());
    expect(names).not.toContain("omega");
    expect(names).not.toContain("you");
    expect(names).not.toContain("needs you");
    const base = screenOf(board(), START + 10);
    for (const screen of [
      base,
      press(base, "Enter").screen,
      press(base, "Right", "Enter").screen,
      press(base, "Right", "Enter", "Enter").screen,
    ])
      for (const line of linesOf(screen)) {
        expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200b\u202e]/u);
        // Omega's own rows never begin with foreign words: those stand behind the thin line or in quotation marks.
        expect(line).not.toMatch(/^\s*(?:Omega wants|▸)/u);
        expect(line.slice(47)).not.toMatch(/^\s*(?:Omega wants|▸)/u);
      }
  });
});

describe("the board as a person sees it: one list and four keys", () => {
  const plain = (
    board: TeamBoardModel,
    now: number,
    size: Partial<Pick<TeamScreen, "columns" | "rows" | "controls" | "others">> = {},
  ): TeamScreen => ({
    ...screenOf(board, now, {}, size),
    ...size,
    view: openedView(FIRST_VIEW, { board }),
  });
  const text = (screen: TeamScreen): string => linesOf(screen).join("\n");

  it("opens as a list with the numbers above it, the marked one works, and one hint", () => {
    const { board, now } = played("team5", 30_000);
    const screen = plain(board(), now, { columns: 100, rows: 24 });
    const lines = linesOf(screen).map((line) => line.trimEnd());
    expect(lines[0]).toMatch(/^ 5 helpers · 2 of 5 done · 1 failed · 31s$/u);
    expect(lines[2]).toMatch(/^ {3}✓ Login reader +done +12s$/u);
    expect(lines[4]).toMatch(
      /^ {3}✗ Orders reader +failed: the provider refused its request +3s$/u,
    );
    expect(lines[5]).toMatch(/^ ❯ ● Search reader /u);
    expect(lines[8]).toBe("   Read what they say to each other");
    expect(lines[9]).toBe("   Stop Omega and the 2 that still work");
    // Right below the list, and nothing after it.
    expect(lines.slice(10, 12)).toEqual(["", " Enter chooses · Esc back"]);
    expect(lines.slice(12).join("")).toBe("");
    // No frames, no arrows, no letters to learn, nothing said twice.
    expect(text(screen)).not.toMatch(/[│─├└▌→■○]|\? all|Tab|Ctrl/u);
    expect(text(screen).match(/Esc/gu)).toHaveLength(1);
  });

  it.each([1, 5, 12, 40, 200, 1_000, 5_000])(
    "%i helpers: Down goes through all of them and the lines below, the mark is always seen",
    (count) => {
      const { board, now } = many(count, Math.floor(count / 3));
      for (const [columns, rows] of [
        [200, 50],
        [120, 36],
        [80, 24],
        [60, 16],
        [40, 12],
      ] as const) {
        let screen = plain(board(), now, { columns, rows });
        // With one helper its page opens at once; Back leads to the chat.
        if (count === 1) {
          expect(press(screen, "Enter").effect).toEqual({ kind: "close" });
          continue;
        }
        screen = press(screen, "Home").screen;
        const { items } = drawTeam(screen);
        const steps = Math.min(items.length, 60);
        for (let step = 0; step < steps; step += 1) {
          const lines = linesOf(screen);
          const where = `${count} at ${columns}x${rows} after ${step} times Down`;
          expect(lines, where).toHaveLength(rows - 1);
          for (const line of lines) expect(cells(line), where).toBeLessThanOrEqual(columns);
          for (const line of lines) expect(cells(line.trimEnd()), where).toBeLessThanOrEqual(100);
          expect(
            lines.filter((line) => line.startsWith(" ❯ ")),
            where,
          ).toHaveLength(1);
          expect(lastRow(screen), where).toContain("Esc back");
          if (step === steps - 1 && steps === items.length)
            expect(lines.find((line) => line.startsWith(" ❯ "))).toContain("Stop Omega and");
          screen = press(screen, "Down").screen;
        }
        // Up from the first one is the last line, so a long list has its end near.
        const last = press(press(screen, "Home").screen, "Up").screen;
        expect(linesOf(last).find((line) => line.startsWith(" ❯ "))).toMatch(
          /Stop Omega and (?:all|both|the)/u,
        );
      }
    },
    60_000,
  );

  it("Enter opens a helper with what can be done below it, and Esc goes back one page at a time", () => {
    const { board, now } = played("fixed5", 6_000);
    const working = [...board().current()].find(
      (helper) => helper.end === undefined && helper.taskId !== undefined,
    )!;
    const list = {
      ...plain(board(), now, { columns: 80, rows: 24, controls: true }),
      view: { ...openedView(FIRST_VIEW, { board: board() }), chosen: working.id },
    };
    const page = press(list, "Enter").screen;
    expect(wordsOf(page)).toMatch(
      new RegExp(
        `${working.name.replace(".", "\\.")} .*waiting · .*its task, from .*❯ Write to it Stop it Back Enter chooses · Esc back`,
        "u",
      ),
    );
    // Write to it: a line to write in; Esc leaves it.
    const writes = press(page, "Enter").screen;
    expect(lastRow(writes)).toContain(`To ${working.name}: `);
    expect(press(writes, "Esc").screen.view).toEqual(page.view);
    expect(press(writes, "H", "i", "Enter").effect).toEqual({
      kind: "write",
      helper: working,
      text: "Hi",
    });
    // Stop it: No is marked, and a yes counts only once the question could be read.
    const asks = press(page, "Down", "Enter").screen;
    expect(wordsOf(asks)).toContain(
      `Stop ${working.name} and mail.ts, the same helper? It cannot go on afterwards. ❯ No, go on Yes, stop`,
    );
    expect(press(asks, "Enter").effect).toBeUndefined();
    expect(press(asks, "Enter").screen.view.question).toBeUndefined();
    expect(press(asks, "Down", "Enter").effect).toBeUndefined();
    const later = { ...asks, now: now + QUESTION_READ_MS + 100 };
    expect(press(later, "Down", "Enter").effect).toEqual({ kind: "stop", helper: working });
    expect(press(later, "Down", "Up", "Enter").effect).toBeUndefined();
    expect(press(later, "Esc").screen.view.question).toBeUndefined();
    // Back and Esc are the same.
    expect(press(page, "End", "Enter").screen.view).toEqual(press(page, "Esc").screen.view);
    expect(press(page, "Esc").screen.view.reader).toBeUndefined();
    expect(press(page, "Esc", "Esc").effect).toEqual({ kind: "close" });
  });

  it("leads to the messages and to one of them, scrolls a long one with Up and Down, and back the same way", () => {
    const { board, now, to } = played("team5", 30_000);
    const [first] = [...board().current()];
    to.onTeamWatch({
      kind: "ask",
      at: now,
      of: {
        teamId: first!.team.nodeId,
        memberId: first!.memberId,
        partId: first!.partId!,
        task: "",
      },
      id: "long",
      to: "candidate-1-mail-reader",
      question: Array.from({ length: 80 }, (_, line) => `Point ${line + 1} of the question.`).join(
        "\n",
      ),
      context: "",
    });
    const list = press(plain(board(), now, { columns: 80, rows: 24 }), "Home", "Up", "Up").screen;
    expect(linesOf(list).find((line) => line.startsWith(" ❯ "))).toContain("Read what they say");
    const messages = press(list, "Enter").screen;
    expect(text(messages)).toMatch(/What they say to each other · \d+/u);
    expect(text(messages)).toMatch(/ ❯ \d\d:\d\d {2}Login reader to Mail reader.* · question/u);
    const one = press(messages, "Enter").screen;
    expect(text(one)).toContain("Point 1 of the question.");
    expect(text(one)).not.toContain("Point 40 of the question.");
    const downs = Array.from({ length: 200 }, () => "Down");
    expect(text(press(one, ...downs).screen)).toContain("Point 80 of the question.");
    expect(text(press(one, ...downs, "Up").screen)).not.toContain("Point 80 of the question.");
    expect(press(one, "Esc").screen.view).toMatchObject({ half: "messages", shows: "messages" });
    expect(press(one, "Esc", "Esc").screen.view).toMatchObject({ half: "team", shows: "team" });
    expect(press(one, "Esc", "Esc", "Esc").effect).toEqual({ kind: "close" });
  });

  it("puts a question of Omega and a helper that needs you where they are seen first", () => {
    const { board, boards, now } = many(200, 20);
    const asker = [...board().current()][150]!;
    boards.asking([
      {
        id: "a",
        what: "npm test",
        by: { teamId: "n", memberId: asker.memberId, partId: asker.partId!, task: "" },
      },
    ]);
    const screen = plain(board(), now, { columns: 80, rows: 24 });
    expect(linesOf(screen)[3]).toMatch(new RegExp(`^ ❯ ● ${asker.name} +needs your yes`, "u"));
    expect(linesOf(screen)[0]).toContain("1 needs you");
    expect(press(screen, "Enter").effect).toEqual({ kind: "question" });
    boards.asking([{ id: "b", what: "npm run probe" }]);
    const own = plain(board(), now, { columns: 80, rows: 24 });
    expect(linesOf(own)[3]).toContain("● Omega asks something");
    expect(press(own, "Home", "Enter").effect).toEqual({ kind: "question" });
  });

  it("keeps its columns where they are while helpers end and new ones begin", () => {
    const { board, to } = team();
    const report = (kind: string, sequence: number, name: string, data: object): void =>
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence,
        timestamp: new Date(START + sequence).toISOString(),
        kind,
        nodeId: "n",
        metadata: { memberId: `unit-${name}`, subtaskId: `s-${name}`, ...data },
      });
    const give = (sequence: number, name: string): void =>
      report("agent.task.delegated", sequence, name, { objective: `Look at src/${name}.ts` });
    // The one that is done goes into the row of the done ones, because the window is low.
    const at = (): number =>
      linesOf(plain(board(), START + 9_000, { columns: 80, rows: 10 }))
        .find((line) => line.includes("● a.ts"))!
        .indexOf("task");
    for (const [index, name] of ["a", "b", "c"].entries()) give(index, name);
    const before = at();
    for (const [index, name] of ["a-much-longer-name", "d"].entries()) give(index + 5, name);
    const wide = at();
    expect(wide).toBeGreaterThan(before);
    for (const [index, name] of ["a-much-longer-name", "d"].entries())
      report("agent.task.completed", index + 9, name, { ok: true, summary: "It is fine." });
    expect(board().counts().done).toBe(2);
    expect(at()).toBe(wide);
  });

  it("writes the tokens of a helper in the same way in its row and on its page", () => {
    const { board, now, to } = played("team5", 30_000);
    const reader = [...board().current()].find((one) => one.end === undefined)!;
    to.onTeamWatch({
      kind: "usage",
      at: now,
      of: {
        teamId: reader.team.nodeId,
        memberId: reader.memberId,
        partId: reader.partId!,
        task: "",
      },
      model: "m",
      inputTokens: 18_900,
      outputTokens: 300,
      cachedTokens: 0,
    });
    const list = {
      ...plain(board(), now),
      view: { ...openedView(FIRST_VIEW, { board: board() }), chosen: reader.id },
    };
    expect(linesOf(list).find((line) => line.startsWith(" ❯ "))).toMatch(/ 19,000 *$/u);
    expect(text(press(list, "Enter").screen)).toContain("19,000 tokens");
  });

  it("shows both answers of a question in every window, and says when a yes came too early to have read it", () => {
    const { board, now } = played("team5", 30_000);
    for (const [columns, rows] of [
      [120, 36],
      [60, 16],
      [40, 12],
    ] as const) {
      const asks = press(plain(board(), now, { columns, rows }), "Home", "Up", "Enter").screen;
      const shown = text(asks);
      expect(shown, `${columns}x${rows}`).toContain("❯ No, go on");
      expect(shown, `${columns}x${rows}`).toContain("  Yes, stop");
      expect(shown).toMatch(/Omega\s+stops too/u);
      const early = press(asks, "Down", "Enter");
      expect(early.effect).toBeUndefined();
      expect(lastRow(early.screen)).toContain("Too quick to have read it: once more");
      expect(press({ ...early.screen, now: now + 700 }, "Enter").effect).toEqual({
        kind: "stop all",
      });
    }
  });

  it("offers nothing that does not reach a helper: one that a background task put to work is not the running team's", () => {
    const { board, to } = team();
    to.onTeamWatch({
      kind: "lane",
      at: START,
      id: "bg-1",
      role: "researcher",
      task: "Look at the shop",
      by: "omega",
    });
    to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "r",
      sequence: 0,
      timestamp: new Date(START).toISOString(),
      kind: "agent.task.delegated",
      nodeId: "n",
      metadata: { memberId: "m", subtaskId: "s", taskId: "t", lane: "bg-1", objective: "Look" },
    });
    const helper = [...board().helpers.values()].find(({ memberId }) => memberId === "m")!;
    expect(helper).toMatchObject({ lane: "bg-1", taskId: "t" });
    const list = plain(board(), START + 1_000, { controls: true });
    const page = {
      ...list,
      view: {
        ...list.view,
        chosen: helper.id,
        reader: { kind: "helper" as const, id: helper.id },
      },
    };
    expect(text(page)).not.toMatch(/Write to it|Stop it/u);
    // The letters from before go by the same rule.
    for (const key of ["m", "p", "x"]) expect(press(page, key).effect, key).toBeUndefined();
    expect(press(page, "x").screen.view.question).toBeUndefined();
  });

  it("never shows the message of the person, and names the team as Omega named its work", () => {
    const { board, now } = played("team5", 30_000);
    const list = plain(board(), now);
    const words = JOB.slice(0, 20);
    const pages = [
      list,
      press(list, "Enter").screen,
      press(list, "2").screen,
      press(list, "0").screen,
    ];
    for (const screen of [...pages, press(pages[2]!, "Home", "Enter").screen])
      expect(text(screen)).not.toContain(words);
    const named = (goal: string): string => {
      const made = team();
      const event = (sequence: number, kind: string, metadata: Record<string, string>): void =>
        made.to.onSocietyBoardEvent({
          protocol: "omega-society-tree-event/v0",
          runId: "r",
          sequence,
          timestamp: new Date(START + sequence).toISOString(),
          kind,
          nodeId: "n",
          metadata,
        });
      event(0, "agent.society.expanded", { goal });
      event(1, "agent.task.delegated", {
        memberId: "a",
        subtaskId: "a",
        objective: "Read src/a.ts",
      });
      event(2, "agent.task.delegated", {
        memberId: "b",
        subtaskId: "b",
        objective: "Read src/b.ts",
      });
      return linesOf(plain(made.board(), START + 9_000))[0]!.trimEnd();
    };
    expect(named("Comparing five laptops")).toMatch(/^ Comparing five laptops · 0 of 2 done/u);
    for (const theirs of [JOB, JOB.toUpperCase(), `Do this: ${JOB}.`, JOB.slice(0, 30), ""])
      expect(named(theirs), theirs).toMatch(/^ 2 helpers · 0 of 2 done/u);
  });

  it("the old keys still work: 0 shows both halves, 1 and 2 one of them, Tab goes from one to the other", () => {
    const { board, now } = played("team5", 30_000);
    const list = plain(board(), now);
    expect(text(press(list, "0").screen)).toContain("MESSAGES");
    expect(press(list, "0", "1").screen.view).toMatchObject({ shows: "team" });
    expect(press(list, "2").screen.view).toMatchObject({ shows: "messages", half: "messages" });
    expect(press(list, "Tab").screen.view).toMatchObject({ shows: "messages", half: "messages" });
    expect(press(list, "Tab", "Tab").screen.view).toMatchObject({ shows: "team", half: "team" });
  });
});

/** `tasks` for one team, each with its role; the first `done` of them have a result, the next `failed` none. */
function given(
  tasks: readonly { readonly task: string; readonly role?: string }[],
  { done = 0, failed = 0 } = {},
) {
  const made = team();
  const report = (kind: string, index: number, data: object, ms: number): void =>
    made.to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "r",
      sequence: ms,
      timestamp: new Date(START + ms).toISOString(),
      kind,
      nodeId: "n",
      metadata: { memberId: `unit-${index}`, subtaskId: `s-${index}`, ...data },
    });
  tasks.forEach(({ task, role }, index) => {
    report(
      "agent.task.delegated",
      index,
      { objective: task, ...(role === undefined ? {} : { role }) },
      index,
    );
    made.to.onTeamWatch({
      kind: "usage",
      at: START + 20_000 + index,
      of: { teamId: "n", memberId: `unit-${index}`, partId: `s-${index}`, task: "" },
      model: "m",
      inputTokens: 500,
      outputTokens: 20,
      cachedTokens: 0,
      usd: 0.01,
    });
  });
  for (let index = 0; index < done + failed; index += 1)
    report(
      "agent.task.completed",
      index,
      index < done
        ? { ok: true, summary: `Part ${index} is there.` }
        : { ok: false, summary: "member failed: 400 {}" },
      30_000 + index,
    );
  return { ...made, now: START + 90_000 };
}

describe("a team that is larger than the window", () => {
  const folders = ["src/pages", "src/shop", "test", "docs/guide"];
  const files = (count: number): { readonly task: string }[] =>
    Array.from({ length: count }, (_, index) => ({
      task: `Write ${folders[index % folders.length]}/part${index}.ts from the plan`,
    }));
  const sizes = [
    [160, 50],
    [110, 34],
    [80, 24],
    [60, 20],
    [50, 14],
  ] as const;

  it.each([50, 200, 1_000])(
    "%i helpers stand in a row for each folder, with its sums",
    (count) => {
      const { board, now } = given(files(count), { done: Math.floor(count / 2), failed: 4 });
      for (const shows of ["both", "team"] as const)
        for (const [columns, rows] of sizes) {
          const screen = screenOf(board(), now, { shows, chosen: "omega" }, { columns, rows });
          const lines = linesOf(screen);
          const where = `${count} at ${columns}x${rows}, ${shows}`;
          expect(lines, where).toHaveLength(rows - 1);
          for (const line of lines) expect(cells(line), where).toBeLessThanOrEqual(columns);
          const groups = drawTeam(screen).items.filter((item) => item.sums === true);
          if (groups.length === 0) {
            // Those who are not done have a row of their own here.
            expect(count / 2, where).toBeLessThan(rows);
            continue;
          }
          expect(groups.map(({ name }) => name).sort(), where).toEqual([...folders].sort());
          expect(
            groups.reduce((sum, { of = [] }) => sum + of.length, 0),
            where,
          ).toBe(count);
        }
    },
    30_000,
  );

  it("says of each group how many are done, how many work, what failed, and what that cost", () => {
    const { board, now } = given(files(200), { done: 100, failed: 4 });
    const screen = screenOf(board(), now, { shows: "team", chosen: "omega" });
    const row = linesOf(screen).find((line) => line.includes("src/pages"));
    expect(row).toMatch(/ ● src\/pages +25 of 50 done · 24 work · 1 failed · \$0\.50 +26,000 *$/u);
    // A cost is never cut: where it has no room it is left out.
    for (let columns = 70; columns < 100; columns += 1)
      expect(linesOf({ ...screen, columns }).join("\n")).not.toMatch(/\$[\d.]*…/u);
    // Enter opens the group: its helpers, the one that failed first.
    const key = drawTeam(screen).items.find((item) => item.name === "src/pages")!.key;
    const open = press({ ...screen, view: { ...screen.view, chosen: key } }, "Enter").screen;
    const { items } = drawTeam(open);
    const at = items.findIndex((item) => item.key === key);
    expect(items.slice(at + 1, at + 51).every((item) => item.kind === "helper")).toBe(true);
    expect(items[at + 1]?.state).toBe("failed");
    expect(press(open, "Enter").screen.view.open.size).toBe(0);
    // Beside the messages the numbers have a second row, and the group has its own words below.
    const beside = linesOf(screenOf(board(), now, { chosen: key }, { rows: 60 })).join("\n");
    expect(beside).toMatch(/src\/pages +● 25 of 50 done/u);
    expect(beside).toContain("24 work · 1 failed");
    expect(beside).toMatch(/Used {4}26k tokens · \$0\.50/u);
  });

  it("puts the group with a helper that needs you first, and that helper below it by name", () => {
    const { board, now } = given(files(200), { done: 100 });
    board().openCards(
      [
        {
          id: "c",
          what: "npm test",
          by: { teamId: "n", memberId: "unit-107", partId: "s-107", task: "" },
        },
      ],
      now - 1_000,
    );
    const screen = screenOf(board(), now, { chosen: "omega" });
    const [, first, second] = drawTeam(screen).items;
    expect(first).toMatchObject({ kind: "group", name: "docs/guide" });
    expect(second).toMatchObject({ kind: "helper", state: "needs you" });
    expect(linesOf(screen).join("\n")).toMatch(/docs\/guide +! 25 of 50 done/u);
  });

  it("tells tasks apart that begin alike, by what follows, and leaves short beginnings as they are", () => {
    const told = (...tasks: readonly string[]): string[] => {
      const { board } = given(tasks.map((task) => ({ task })));
      return [...board().current()].map((helper) => doingOf(board(), helper, START + 21_000));
    };
    expect(
      told(
        "Write comprehensive tests for src/prices.js. Inspect the module first.",
        "Write comprehensive tests for src/orders.js. Inspect the module first.",
      ),
    ).toEqual([
      "task “… src/prices.js. Inspect the module first.”",
      "task “… src/orders.js. Inspect the module first.”",
    ]);
    expect(told("Read src/login.ts", "Read src/orders.ts")).toEqual([
      "task “Read src/login.ts”",
      "task “Read src/orders.ts”",
    ]);
    // Two that are the same have nothing that tells them apart.
    expect(told("Look at all of the pages twice", "Look at all of the pages twice")).toEqual([
      "task “Look at all of the pages twice”",
      "task “Look at all of the pages twice”",
    ]);
  });

  it("reads without the signs of bold words and headings, and leaves paths, code and questions to you alone", () => {
    expect(withoutSigns("## Findings\n\nAssigned name: **prices-tests**, **all** done")).toBe(
      "Findings\n\nAssigned name: prices-tests, all done",
    );
    for (const same of [
      "src/**/x/**/*.ts",
      "rm **/a.ts **/b.ts",
      "2 ** 3 ** 4",
      "#hashtag and a**b**c",
      "** not bold **",
    ])
      expect(withoutSigns(same), same).toBe(same);
    expect(withoutSigns("Run `npm test`:\n```sh\n# all\nnpm i **a** `b`\n```\nDone")).toBe(
      "Run npm test:\n  # all\n  npm i **a** `b`\nDone",
    );
    // A long text costs one walk.
    const began = performance.now();
    withoutSigns("**a ".repeat(200_000));
    expect(performance.now() - began).toBeLessThan(1_000);

    const { board, now } = given([{ task: "Write the page" }, { task: "Write the tests" }], {
      done: 1,
    });
    const [helper] = [...board().current()];
    board().feed.add({
      at: now,
      kind: "result",
      from: helper!.id,
      to: ["omega"],
      text: "# Result\nThe **page** is there.",
    });
    const shown = screenOf(board(), now, { shows: "messages", half: "messages" });
    expect(linesOf(shown).join("\n")).toMatch(/ Result *\n +The page is there\./u);
    expect(press(shown, "c").effect).toEqual({
      kind: "copy",
      text: "# Result\nThe **page** is there.",
    });
    expect(linesOf(press(shown, "Enter").screen).join("\n")).toContain("The page is there.");
    board().feed.add({
      at: now,
      kind: "needs",
      from: helper!.id,
      to: ["you"],
      text: "echo **now**",
    });
    expect(linesOf(shown).join("\n")).toContain("echo **now**");
  });

  it("in the one list: who needs you in a row of its own, below it a row for each folder, and Down reaches all of it", () => {
    const { board, now } = given(files(200), { done: 100, failed: 4 });
    board().openCards(
      [
        {
          id: "c",
          what: "npm test",
          by: { teamId: "n", memberId: "unit-107", partId: "s-107", task: "" },
        },
      ],
      now - 1_000,
    );
    for (const [columns, rows] of sizes) {
      let screen: TeamScreen = {
        ...screenOf(board(), now, {}, { columns, rows }),
        view: openedView(FIRST_VIEW, { board: board() }),
      };
      const where = `${columns}x${rows}`;
      const { items } = drawTeam(screen);
      expect(items[0], where).toMatchObject({ kind: "helper", state: "needs you" });
      expect(
        items
          .filter(({ sums }) => sums === true)
          .map(({ name }) => name)
          .sort(),
        where,
      ).toEqual([...folders].sort());
      screen = press(screen, "Home").screen;
      for (const item of items) {
        const lines = linesOf(screen);
        expect(lines, where).toHaveLength(rows - 1);
        for (const line of lines)
          expect(cells(line.trimEnd()), where).toBeLessThanOrEqual(Math.min(columns, 100));
        expect(
          lines.filter((line) => line.startsWith(" ❯ ")),
          `${where} ${item.key}`,
        ).toHaveLength(1);
        expect(screen.view.chosen, where).toBe(item.key);
        screen = press(screen, "Down").screen;
      }
      // Enter opens a group; then whoever needs you stands in it, once, and Down still goes through all of it.
      const key = items.find(({ name }) => name === "docs/guide")!.key;
      const open = press({ ...screen, view: { ...screen.view, chosen: key } }, "Enter").screen;
      const seen = drawTeam(open).items.filter(({ kind }) => kind === "helper");
      expect(seen, where).toHaveLength(50);
      expect(new Set(seen.map((item) => item.key)).size, where).toBe(50);
      expect(seen[0], where).toMatchObject({ state: "needs you" });
    }
  });

  it("goes by the roles where there are several, and by the state where nothing tells them apart", () => {
    const names = (tasks: readonly { readonly task: string; readonly role?: string }[]) =>
      drawTeam(screenOf(given(tasks, { done: 20 }).board(), START + 90_000, { chosen: "omega" }))
        .items.filter((item) => item.kind === "group")
        .map(({ name }) => name);
    const roles = ["tester", "writer", "level-designer"] as const;
    expect(names(files(90).map((one, index) => ({ ...one, role: roles[index % 3]! })))).toEqual([
      "Tester",
      "Writer",
      "Level designer",
    ]);
    const laptops = Array.from({ length: 90 }, (_, index) => ({ task: `Look at laptop ${index}` }));
    expect(names(laptops)).toEqual(["working", "done"]);
  });
});

describe("the files that helpers work on", () => {
  /** Five helpers of a shop: each step is `helper, what it does, file, how it ended`. */
  const shop = (
    ...steps: readonly (readonly [number, "reading" | "changing" | "writing", string, boolean?])[]
  ) => {
    const made = given(
      ["prices", "orders", "cart", "mail", "stock"].map((name) => ({
        task: `Write tests for src/${name}.js and nothing else`,
      })),
    );
    steps.forEach(([index, doing, file, ok], at) => {
      const did = { reading: "read", changing: "changed", writing: "wrote" }[doing];
      const step = {
        at: START + 40_000 + at,
        of: { teamId: "n", memberId: `unit-${index}`, partId: `s-${index}`, task: "" },
        id: `c${at}`,
        words: { doing, did, subject: file },
        ...(doing === "reading" ? {} : { file }),
      };
      made.to.onTeamWatch({ kind: "step", ...step });
      if (ok !== undefined) made.to.onTeamWatch({ kind: "step-end", ...step, ok, output: "" });
    });
    return made;
  };
  const rowOf = (screen: TeamScreen, name: string): string =>
    linesOf(screen).find(
      (line) =>
        line.includes(`● ${name} `) || line.includes(`├ ${name} `) || line.includes(`└ ${name} `),
    ) ?? "";

  it("stand beside each helper over the whole width: what it changes, else what it has read", () => {
    const { board, now } = shop(
      [0, "reading", "src/prices.js", true],
      [0, "writing", "test/prices.test.js", true],
      [0, "changing", "src/prices.js", true],
      [1, "reading", "src/orders.js", true],
      [2, "writing", "a/very/long/way/to/the/folder/of/all/tests/test/cart.test.js"],
      [3, "changing", "src/mail.js", false],
    );
    const screen = screenOf(board(), now, { shows: "team", chosen: "omega" });
    expect(rowOf(screen, "prices.js")).toMatch(/ · src\/prices\.js \+1 /u);
    expect(rowOf(screen, "orders.js")).toContain(" · read src/orders.js");
    // The end of a long path stays, and a change that did not work is none.
    expect(rowOf(screen, "cart.js")).toMatch(/writing a\/very\/long/u);
    expect(rowOf(screen, "mail.js")).not.toContain("src/");
    for (const columns of [100, 110, 160, 200])
      for (const line of linesOf({ ...screen, columns }))
        expect(cells(line)).toBeLessThanOrEqual(columns);
    // Without a place of its own the file stands behind what the helper does.
    const small = screenOf(board(), now, { chosen: "omega" }, { columns: 80, rows: 24 });
    expect(rowOf(small, "orders.js")).toMatch(/ · (?:read )?(?:src|…)\S*orders\.js /u);
    expect(rowOf(small, "prices.js")).toMatch(/ · (?:src|…)\S*prices\.js \+1 /u);
    // Its page has all of them, and so has the old view below the list.
    const [first] = [...board().current()];
    const page = press({ ...screen, view: { ...screen.view, chosen: first!.id } }, "Enter").screen;
    expect(wordsOf(page)).toContain("changed src/prices.js, test/prices.test.js");
    const below = linesOf(screenOf(board(), now, { chosen: first!.id }, { rows: 50 })).join("\n");
    expect(below).toContain("Changed");
  });

  it("say when two helpers change the same one, in both rows and first in the list of files", () => {
    const { board, now } = shop(
      [0, "changing", "src/shared.js", true],
      [1, "changing", "src/orders.js", true],
      [2, "changing", "src/shared.js"],
    );
    const screen = screenOf(board(), now, { shows: "team", chosen: "omega" });
    expect(rowOf(screen, "prices.js")).toContain(" · src/shared.js, also cart.js ");
    // Three keys lead to all of them: up to the last line, up to the one of the files, Enter.
    const list = { ...screen, view: { ...screen.view, chosen: "act files" } };
    expect(linesOf(list).find((line) => line.startsWith(" ❯ "))).toContain(
      "See which files they change",
    );
    const files = press(list, "Enter").screen;
    const lines = linesOf(files);
    const at = lines.findIndex((line) => line.includes("Files that are changed"));
    expect(lines[at + 1]).toMatch(/src\/shared\.js +prices\.js and cart\.js/u);
    expect(lines[at + 2]).toMatch(/src\/orders\.js +orders\.js/u);
    expect(linesOf(files).some((line) => line.startsWith(" ❯ Back"))).toBe(true);
    expect(press(files, "Enter").screen.view).toEqual(press(files, "Esc").screen.view);
    expect(press(files, "Esc").screen.view.reader).toBeUndefined();
    const [first] = [...board().current()];
    const page = press({ ...screen, view: { ...screen.view, chosen: first!.id } }, "Enter").screen;
    expect(wordsOf(page)).toContain("changed src/shared.js cart.js changes src/shared.js too");
  });

  it("are not spoken of in a team that has touched none", () => {
    const { board, now } = shop();
    const screen = screenOf(board(), now, { shows: "team", chosen: "omega" });
    expect(linesOf(screen).slice(1).join("\n")).not.toMatch(/Files|\bfile\b|change/u);
  });
});

describe("a helper that says itself that it could not do its part", () => {
  it("is known by its own words, and what it could not verify or find stays a finding", () => {
    // The words of real helpers.
    for (const [text, said] of [
      [
        "Inspected `src/prices.js`.\n\nI could not create `test/prices.test.js` because no file-writing tool is available.",
        "I could not create test/prices.test.js because no file-writing tool is available.",
      ],
      [
        "`docs/` does not exist. This lane has no file-writing tool, so I could not create `docs/cart.md`.",
        "This lane has no file-writing tool, so I could not create docs/cart.md.",
      ],
      [
        "I cannot complete the requested repair in this lane.\n\nIt is blocked.",
        "I cannot complete the requested repair in this lane.",
      ],
      [
        "Checker result: **blocked — `npm test` could not be executed.** Evidence:",
        "Checker result: blocked — npm test could not be executed.",
      ],
      [
        "- I am restricted to inspection-only work and cannot create the missing tests.",
        "I am restricted to inspection-only work and cannot create the missing tests.",
      ],
      ["It is late; I couldn’t finish the tests.", "I couldn’t finish the tests."],
      [
        "I’m unable to implement this without the schema.",
        "I’m unable to implement this without the schema.",
      ],
      ["Sorry, but I can’t create the file.", "Sorry, but I can’t create the file."],
      ["Unable to complete the task: no access.", "Unable to complete the task: no access."],
      ["I have not been able to finish the page.", "I have not been able to finish the page."],
      ["Status: blocked. The key is missing.", "Status: blocked."],
    ] as const)
      expect(couldNotDo(text), text).toBe(said);
    for (const text of [
      "I cannot verify live product pages, inventory, or a December 2026 generation.",
      "I can’t verify live pricing, so I cannot truthfully certify which model is the current one.",
      "I could not find any fault in src/cart.js.",
      "Users cannot create an account: the form is never sent. I fixed it.",
      "Object.hasOwn() is missing in older browsers, so the page cannot run there.",
      "Test result: failed, two of nine tests are red.",
      "```js\n// I cannot run this\n```\nDone.",
      "Vehicles can be created, entered, and blocked by the world.",
      "The review could not be better.",
      // The part is made; that something was not run or tried is a finding.
      "The cart is done in js/cart.js. I could not run it in a browser here, so please open it once.",
      "I have added the page. I could not execute the test suite because I have no shell.",
      "I was unable to make it any smaller than 12 KB, which is below the 20 KB you asked for.",
      "I can't write to files outside my part, so I left main.js alone, as asked.",
      // The program that is described, not the helper.
      "Fixed. Before the change we could not save an empty cart; now it saves.",
      "When the user is signed out we cannot submit the form. I repaired it in form.ts.",
      // An ordinary sentence behind the word.
      "Status: incomplete orders are now shown in red.",
      "Result: blocked users can no longer sign in. Test added.",
      "Verdict: not possible to reproduce, the code is right as it is.",
      // It went another way, or nothing was left to do.
      "I cannot edit the lock file, so I changed the version in package.json.",
      "I could not complete the drawing in SVG and made it with CSS instead.",
      "All 12 tests pass. I can't change anything in this.",
      "We cannot run two servers on one port, so I moved the second one to 3001. Fixed.",
      "Result: incomplete orders are listed first.",
      "Status: not started tasks are shown in grey now.",
      // Somebody else says it.
      'Customers write "I cannot change my address" in 14 of 60 reviews.',
      '- "I couldn\'t complete the form" (review 12)',
      "The user story says: as a guest I cannot create a list.",
      "As a guest, I cannot create a list.",
      "Customer 7: I cannot change my address.",
      "> I cannot complete the order",
      "The author writes “I could not finish the migration”, but it is complete in the code.",
      'The page says "Sorry. I cannot complete your order." when the card is refused.',
      "",
    ])
      expect(couldNotDo(text), text).toBeUndefined();
    const began = performance.now();
    couldNotDo("I am not and and ".repeat(100_000));
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  it("is not done: its row, the counts, the filter and the words in the chat say so, with its own sentence", () => {
    const { board, now, boards } = given(
      ["prices", "orders", "cart"].map((name) => ({ task: `Write tests for ${name}` })),
      { done: 1 },
    );
    const ends = (index: number, ok: boolean, text: string): void => {
      const of = { teamId: "n", memberId: `unit-${index}`, partId: `s-${index}`, task: "" };
      boards.watch({ kind: "result", at: now, of, text });
      boards.event({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence: 90_000 + index,
        timestamp: new Date(now).toISOString(),
        kind: "agent.task.completed",
        nodeId: "n",
        metadata: { memberId: of.memberId, subtaskId: of.partId, ok, summary: text.slice(0, 200) },
      });
    };
    const words = `${"I looked at all of it. ".repeat(12)}\nI could not write the file because I may only read.`;
    ends(1, true, words);
    ends(2, false, "I cannot write the tests here.");
    const [first, second, third] = [...board().current()];
    expect([first, second, third].map((helper) => stateOf(helper!))).toEqual([
      "done",
      "could not",
      "could not",
    ]);
    expect(board().counts()).toMatchObject({ all: 3, done: 1, couldNot: 2, failed: 0 });
    const lines = linesOf(screenOf(board(), now, { chosen: "omega" }, { columns: 80, rows: 24 }));
    expect(lines[1]).toContain("1 done so far · 2 could not do all of it");
    expect(lines.join("\n")).toMatch(/✗ could not “I could not write the file/u);
    const failed = press(screenOf(board(), now, { chosen: "omega" }), "f", "f", "f").screen;
    expect(failed.view.filter).toBe("failed");
    expect(drawTeam(failed).items.filter(({ kind }) => kind === "helper")).toHaveLength(2);
    // The message holds all of its words, and the whole result counts for nothing less than one.
    expect(board().feed.kept.at(-2)).toMatchObject({ kind: "result", text: words });
    boards.messageEnded("ended", "The tests are not written yet.");
    expect(rowText(board())).toMatch(
      /3 helpers: 1 done, 2 could not do all of it · \S+: I could not write the file/u,
    );
    expect(linesOf(screenOf(board(), now, { chosen: "omega" })).join("\n")).toContain("Not all");
  });

  it("is told of an earlier try too, which then adds up to all of its helpers", () => {
    const { board, now, to } = given(
      ["prices", "orders", "cart", "mail"].map((name) => ({ task: `Write tests for ${name}` })),
      { done: 2, failed: 1 },
    );
    const event = (
      sequence: number,
      kind: string,
      nodeId: string,
      metadata: Record<string, string | boolean>,
    ): void =>
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence,
        timestamp: new Date(now + sequence).toISOString(),
        kind,
        nodeId,
        metadata,
      });
    event(90_001, "agent.task.completed", "n", {
      memberId: "unit-3",
      subtaskId: "s-3",
      ok: true,
      summary: "I could not write the tests: the folder is read only.",
    });
    event(90_002, "agent.society.expanded", "n2", {
      parentId: "n",
      goal: "Do the rest",
      trigger: "grow-on-struggle",
    });
    event(90_003, "agent.task.delegated", "n2", {
      memberId: "unit-9",
      subtaskId: "s-9",
      objective: "Write tests for mail once more",
    });
    const text = linesOf(
      screenOf(board(), now + 95_000, { chosen: "omega" }, { columns: 200 }),
    ).join("\n");
    expect(text).toContain("First try: 2 done · 1 could not do all of it · 1 gave no result");
    expect(board().feed.kept.find(({ kind }) => kind === "try")?.note).toMatch(
      /\n1 of 4 gave no result: [^:]+, 1 could not do all of it: [^:]+\./u,
    );
  });

  it("a part that began before the plan was told counts once, and a plan that Omega laid aside leaves nothing over", () => {
    const early = team();
    const give = (sequence: number, subtaskId: string): void =>
      early.to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence,
        timestamp: new Date(START + sequence).toISOString(),
        kind: "agent.task.delegated",
        nodeId: "n",
        metadata: { memberId: "candidate-0-test", subtaskId, objective: `Do ${subtaskId}` },
      });
    give(1, "prices-tests");
    early.to.onTeamWatch({ kind: "tasks", at: START + 2, runId: "r", tasks: 2 });
    expect(early.board().toBegin).toBe(1);
    give(3, "orders-tests");
    expect(early.board().toBegin).toBe(0);

    // A plan of seven tasks: a team does one of them, and Omega does the rest itself and answers.
    const aside = given([{ task: "Build the game" }, { task: "Check the game" }], { done: 2 });
    aside.to.onTeamWatch({ kind: "tasks", at: START, runId: PLAN_RUN, tasks: 7 });
    aside.to.onTeamWatch({ kind: "forming", at: START, talk: false, planned: true });
    expect(aside.board().toBegin).toBe(6);
    aside.boards.messageEnded("ended", "The game is there.");
    expect(rowText(aside.board())).toContain("2 helpers: 2 done");
    expect(rowText(aside.board())).not.toContain("not begun");
  });

  it("has one name everywhere, also in what was said to it before it had its task", () => {
    const made = team();
    const { board } = made;
    let sequence = 0;
    const give = (memberId: string, subtaskId: string, objective: string): void =>
      made.to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence: sequence++,
        timestamp: new Date(START + sequence * 1_000).toISOString(),
        kind: "agent.task.delegated",
        nodeId: "n",
        metadata: { memberId, subtaskId, objective },
      });
    give("candidate-0-explore", "designer", "Look at the shop and settle the coupon format");
    give("candidate-2-test", "checker", "Say what the tests of the shop are");
    const of = { teamId: "n", memberId: "candidate-0-explore", partId: "designer", task: "" };
    const ask = {
      at: START + 5_000,
      of,
      id: "q",
      to: "candidate-1-implement",
      question: "Is this the format?",
      context: "",
    };
    made.to.onTeamWatch({ kind: "ask", ...ask });
    const text = (): string =>
      linesOf(screenOf(board(), START + 20_000, { chosen: "omega" })).join("\n");
    expect(text()).toContain("Designer → Implement (not begun) · question");
    expect(text()).toContain("for Implement (not begun) to answer");
    give("candidate-1-implement", "builder", "Build the coupons");
    const builder = [...board().current()].find(({ name }) => name === "Builder")!;
    expect(text()).toContain("Designer → Builder · question");
    expect(text()).toContain("for Builder to answer");
    expect(text()).not.toContain("Implement");
    // The question is among what it heard, and the answer comes from it.
    expect(board().feed.countFor(builder.id)).toBe(2);
    made.to.onTeamWatch({ kind: "ask-end", ...ask, at: START + 9_000, ok: true, reply: "Yes." });
    expect(text()).toContain("Builder → Designer · answer, after 4s");
    expect([...builder.answered.values()]).toEqual([1]);
    const [designer] = [...board().current()];
    expect([...designer!.asked]).toEqual([[builder.id, 1]]);
  });
});

describe("keys", () => {
  it("acts on the helper that was marked, also when the rows moved", () => {
    const { board, now, to } = played("fixed5", 6_000);
    const marked = [...board().current()].find(
      (helper) => helper.end === undefined && helper.taskId !== undefined,
    )!;
    const screen = {
      ...screenOf(board(), now, { chosen: marked.id, sort: "state" as const }),
      controls: true,
    };
    for (const step of recordedTeam("fixed5").steps)
      if (step.ms > 6_000 && step.ms < 10_000) step.play(to);
    const asked = press(screen, "x").screen;
    expect(wordsOf(asked)).toMatch(
      new RegExp(`Stop ${marked.name}.*\\? It cannot go on afterwards\\. ❯ No, go on`, "u"),
    );
    expect(press(asked, "y").effect).toBeUndefined();
    const later = { ...asked, now: now + 700 };
    expect(press(later, "y").effect).toEqual({ kind: "stop", helper: marked });
    expect(press(later, "n").effect).toBeUndefined();
  });

  it("marks the closed row a chosen helper has gone into", () => {
    const { board, now } = played("teams2b", 30_000);
    const manager = [...board().current()][0]!;
    const lines = linesOf(
      screenOf(board(), now, { chosen: manager.id }, { columns: 70, rows: 24 }),
    );
    expect(lines.find((line) => line.startsWith("❯"))).toContain("Team 1");
    expect(lines.find((line) => line.includes("MESSAGES"))).not.toContain("with");
  });

  it("goes back one step at a time and closes at the end", () => {
    const { board, now } = played("team5", 30_000);
    const helper = [...board().current()][1]!;
    // A helper, a message of it, that message over the whole width.
    const deep = press(
      screenOf(board(), now, { chosen: helper.id }),
      "Enter",
      "Home",
      "Enter",
      "Enter",
    ).screen;
    expect(deep.view).toMatchObject({ wide: true, reader: { kind: "message" } });
    expect(press(deep, "Esc").screen.view).toMatchObject({
      wide: false,
      reader: { kind: "message" },
    });
    expect(press(deep, "Esc", "Esc").screen.view.reader).toMatchObject({
      kind: "helper",
      id: helper.id,
    });
    expect(press(deep, "Esc", "Esc", "Esc").screen.view.reader).toBeUndefined();
    expect(press(deep, "Esc", "Esc", "Esc").effect).toBeUndefined();
    expect(press(deep, "Esc", "Esc", "Esc", "Esc").effect).toEqual({ kind: "close" });
  });

  it("opens with the helper itself when there is only one, and one Esc leads to the chat", () => {
    const { board, now } = many(1, 0);
    const screen = screenOf(board(), now);
    expect(screen.view.reader).toMatchObject({ kind: "helper" });
    expect(press(screen, "Esc").effect).toEqual({ kind: "close" });
  });

  it("finds, filters and sorts without losing anybody", () => {
    const { board, now } = many(30, 10);
    const screen = screenOf(board(), now, { chosen: "omega" });
    const found = press(screen, "/", "page7", "Enter").screen;
    expect(
      drawTeam(found)
        .items.filter((item) => item.kind === "helper")
        .map((item) => item.name),
    ).toEqual(["page7.tsx"]);
    expect(drawTeam(press(found, "Esc").screen).items.length).toBeGreaterThan(5);
    const done = press(screen, "f", "f", "f", "f").screen;
    expect(drawTeam(done).items.filter((item) => item.kind === "helper")).toHaveLength(10);
    expect(
      drawTeam(press(screen, "s", "s").screen).items.filter((item) => item.kind === "helper"),
    ).toHaveLength(30);
  });

  it("stops all only after a question, and only a helper that can be stopped alone", () => {
    const { board, now } = played("team5", 30_000);
    const screen = screenOf(board(), now, { chosen: "omega" });
    const asked = press(screen, "x").screen;
    expect(wordsOf(asked)).toContain(
      "Stop the 2 that still work? They cannot go on afterwards. Omega stops too, so this message gets no answer. What was done stays, and /continue goes on. ❯ No, go on Yes, stop",
    );
    expect(press({ ...asked, now: now + 700 }, "y").effect).toEqual({ kind: "stop all" });
    const working = [...board().current()].find((helper) => helper.end === undefined)!;
    expect(
      linesOf(press({ ...screen, view: { ...screen.view, chosen: working.id } }, "x").screen).at(
        -1,
      ),
    ).toContain("cannot be stopped alone yet");
  });

  it("says that they are being stopped only until they have, then the keys stand there again", () => {
    const { boards, board, now } = played("team5", 30_000);
    const screen = screenOf(board(), now, { chosen: "omega" });
    const last = lastRow;
    const asked = press(screen, "x").screen;
    const later = { ...asked, now: now + QUESTION_READ_MS + 100 };
    const stopping = press(later, "y").screen;
    expect(last(stopping)).toContain("All helpers of this team are being stopped.");
    boards.messageEnded("stopped by you", undefined);
    expect(last(stopping)).toContain("Enter chooses · Esc back");
    // A question that nobody has to answer any more goes with them, and a late yes stops nothing.
    expect(last(later)).toContain("Enter chooses · Esc back");
    const late = press(later, "y");
    expect(late.effect).toBeUndefined();
    expect(last(late.screen)).toContain("Nobody had to be stopped any more.");
    // The next key is a key again.
    expect(last(press(late.screen, "Down").screen)).toContain("Enter chooses · Esc back");
  });

  it("asks what else goes on before it stops all helpers of one of two teams", () => {
    const { board, now } = played("team5", 30_000);
    const asked = press(screenOf(board(), now, { chosen: "omega" }), "x").screen;
    const words = (elsewhere: number, columns: number): string =>
      wordsOf({ ...asked, elsewhere, columns });
    expect(words(0, 110)).toMatch(
      /that still work\? They cannot go on afterwards\. Omega stops too, .* goes on\. ❯ No/u,
    );
    for (const columns of [110, 80, 60])
      expect(words(5, columns)).toMatch(
        /Stop the \d that still work\? They cannot go on afterwards\. Omega stops too, .* 5 others in the background go on\. ❯ No/u,
      );
    expect(words(1, 60)).toMatch(/ 1 other in the background goes on\. ❯ No/u);
  });

  it("names the other row that a stop ends too, because one helper has both", () => {
    const { board, now } = played("fixed5", 6_000);
    const [first, second] = [...board().current()].filter(
      (helper) => helper.memberId === "agent-0-manager",
    );
    const asked = press(
      { ...screenOf(board(), now, { chosen: second!.id }), controls: true },
      "x",
    ).screen;
    expect([first!.name, second!.name]).toEqual(["Manager", "mail.ts"]);
    expect(wordsOf(asked)).toContain(
      "Stop mail.ts and Manager, the same helper? It cannot go on afterwards. ❯ No, go on",
    );
  });

  it("copies without the last line break", () => {
    const { board, now } = played("team5", 30_000);
    const helper = [...board().current()].find((one) => one.name === "Login reader")!;
    const { effect, screen } = press(screenOf(board(), now, { chosen: helper.id }), "c");
    expect(effect).toMatchObject({ kind: "copy", text: expect.stringMatching(/reader says\.$/u) });
    expect(screen.view.notice).toBe("1 line copied");
  });

  it("chooses with a click, opens with a second one, and the wheel moves", () => {
    const { board, now } = played("team5", 30_000);
    const screen = screenOf(board(), now);
    const row = linesOf(screen).findIndex((line) => /[├└] Orders reader/u.test(line)) + 1;
    const first = clickTeam(screen, { row, col: 10 }).view;
    expect(board().helper(first.chosen)?.name).toBe("Orders reader");
    expect(first.reader).toBeUndefined();
    expect(clickTeam({ ...screen, view: first }, { row, col: 10 }).view.reader).toMatchObject({
      kind: "helper",
      id: first.chosen,
    });
    const message = linesOf(screen).findIndex((line) => line.slice(47).includes("· question")) + 1;
    expect(clickTeam(screen, { row: message, col: 70 }).view).toMatchObject({ half: "messages" });
    expect(wheelTeam(screen, 1).view.chosen).not.toBe(screen.view.chosen);
  });
});

describe("small things that must be true", () => {
  it("a search marks what it found, and Enter opens it", () => {
    const { board, now } = many(20, 5);
    const screen = screenOf(board(), now, { reader: { kind: "helper", id: "h1" } });
    const found = press(screen, "/", "p", "a", "g", "e", "1", "2", "Enter").screen;
    expect(board().helper(found.view.chosen)?.name).toContain("page12");
    expect(press(found, "Enter").screen.view.reader).toMatchObject({
      kind: "helper",
      id: found.view.chosen,
    });
  });

  it("says what a helper that can only report asks for, and calls nothing new after the end", () => {
    const { board, boards, now } = played("tree30b", 20_000);
    const working = [...board().current()].find((helper) => helper.end === undefined)!;
    boards.asking([
      {
        id: "a1",
        what: "npm test",
        by: { runId: working.team.runId, memberId: working.memberId, task: "" },
      },
    ]);
    expect(linesOf(screenOf(board(), now)).join("\n")).toContain("needs your yes: npm test");
    boards.messageEnded("ended", "_Verification notice — from the receipts._\n\nAll is done.");
    // The engine's notice in one sentence of the board; a person has no use for its receipts.
    const nobody = [...board().current()].filter(({ end }) => end !== "done");
    expect(nobody.length).toBeGreaterThan(5);
    expect(board().feed.kept.at(-1)?.text).toBe(
      `All is done.\n\n${nobody.length} helpers gave no result.`,
    );
    const scrolled = press(screenOf(board(), now, {}, { rows: 20 }), "Right", "Home").screen;
    expect(linesOf(scrolled).join("\n")).toMatch(/\d+ more below/u);
    expect(linesOf(scrolled).join("\n")).not.toMatch(/\d+ new below/u);
  });
});

describe("the row in the chat", () => {
  const rowOf = (boards: TeamBoards, board: TeamBoardModel, now: number, columns = 110): string =>
    teamChatRow(board, { said: boards.sentence(board, now) }, now, columns, "/team")
      .map((piece) => piece.text)
      .join("");
  it("says how many work, what one of them said last, and how to open the board", () => {
    const { boards, board, now } = played("team5", 7_000);
    // Long after the failure, and the model has just answered them.
    for (const helper of board().current()) helper.heardAt = now + 119_000;
    const row = rowOf(boards, board(), now + 120_000);
    expect(row).toMatch(
      /^ {2}team {4}4 work, 1 failed · .* · Mail reader to Login reader: “No\. src\/mail\.ts trims/u,
    );
    expect(row.endsWith("/team opens it")).toBe(true);
    expect(cells(row)).toBe(110);
  });

  it("is one row at every width and keeps the numbers and the door", () => {
    const { boards, board, now } = played("team5", 30_000);
    for (const columns of [60, 70, 80, 110, 200]) {
      const row = rowOf(boards, board(), now, columns);
      expect(cells(row)).toBeLessThanOrEqual(columns);
      expect(row).toContain("2 done, 2 work, 1 failed");
      expect(row).toContain("/team opens it");
    }
  });

  it("says that requests wait to be sent again, and for how long", () => {
    const { boards, board, now } = played("team5", 7_000);
    const wait = { calls: 3, reason: "rate limited", nextAtMs: now + 4_000 };
    const row = teamChatRow(
      board(),
      { said: boards.sentence(board(), now), wait },
      now,
      110,
      "/team",
    )
      .map((piece) => piece.text)
      .join("");
    expect(row).toContain("3 requests wait: rate limited, next try in 4s");
  });

  it("says the same as one of the rows above the input, without a time of its own, and asks there too", () => {
    const { boards, board, now } = played("team5", 7_000);
    const news = { said: boards.sentence(board(), now) };
    vi.spyOn(Date, "now").mockReturnValue(now);
    const inRun = teamInRun(board(), () => news, false);
    const [label, text] = inRun.words(200);
    vi.restoreAllMocks();
    const row = teamChatRow(board(), news, now, 210, "/team")
      .map((piece) => piece.text)
      .join("");
    expect([label, inRun.needYou, inRun.asksFirst, inRun.asked]).toEqual([
      "team",
      0,
      true,
      undefined,
    ]);
    expect(text).toBe("4 work, 1 failed · Orders reader: the provider refused its request");
    expect(row).toContain(
      "4 work, 1 failed · 7s · Orders reader: the provider refused its request",
    );
    const asked = teamInRun(board(), () => news, true).asked;
    expect(asked?.(108)).toMatch(
      /^Stop all \d helpers\? They cannot go on afterwards\. Esc again/u,
    );
    expect(cells(asked?.(60) ?? "")).toBeLessThanOrEqual(60);
    // While they work the second row is theirs; after them it is Omega's own, and the third one says how they ended.
    const partly = teamInRun(played("team5", 30_000).board(), () => ({}), false);
    expect([partly.atWork, partly.ended]).toEqual([true, "2 helpers done, 1 failed"]);
    const whole = played("team5");
    whole.boards.messageEnded("ended", "The team is done.");
    const over = teamInRun(whole.board(), () => ({}), false);
    expect([over.atWork, over.ended]).toEqual([false, "3 helpers done, 1 failed, 1 stopped"]);
    // One helper is named, not called a team.
    const alone = team();
    alone.to.onSocietyBoardEvent({
      protocol: "omega-society-tree-event/v0",
      runId: "r",
      sequence: 0,
      timestamp: new Date(START).toISOString(),
      kind: "agent.task.delegated",
      nodeId: "n",
      metadata: { memberId: "candidate-0-map-maker", objective: "Draw the streets" },
    });
    expect(teamInRun(alone.board(), () => ({}), false).words(80)).toEqual([
      "helper",
      expect.stringMatching(/^Map maker works/u),
    ]);
  });

  it("stands above the input as a whole team for a person who set that", () => {
    const { board, now } = played("team5", 30_000);
    const rows = teamAbove(board(), now, 80, 12);
    const text = rows.map((row) => row.map((piece) => piece.text).join("")).join("\n");
    expect(rows.length).toBeLessThanOrEqual(12);
    expect(text).toMatch(
      /2 done so far · 2 work · 1 failed[\s\S]*Orders reader +✗ failed +the provider refused/u,
    );
  });

  it("says after half a minute that nothing new came, not that the model is silent, and takes it back with the first word", () => {
    const { boards, to, board } = team();
    const row = (ms: number): string => rowOf(boards, board(), START + ms, 160);
    const usage = (ms: number, of?: object): void =>
      to.onTeamWatch({
        kind: "usage",
        at: START + ms,
        model: "m",
        inputTokens: 10,
        outputTokens: 1,
        cachedTokens: 0,
        ...(of !== undefined ? { of } : {}),
      } as TeamWatchEvent);
    to.onTeamWatch({ kind: "forming", at: START, talk: true });
    expect(row(29_000)).not.toContain("nothing new");
    expect(row(40_000)).toContain("is being put together · 40s · nothing new for 40s");
    usage(41_000);
    expect(row(60_000)).not.toContain("nothing new");
    expect(row(75_000)).toContain("nothing new for 34s");
    // Two begin at the same moment, and neither hears anything.
    const helpers = ["login", "mail"].map((name, sequence) => {
      const memberId = `candidate-${sequence}-${name}-reader`;
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence,
        timestamp: new Date(START + 80_000).toISOString(),
        kind: "agent.task.delegated",
        nodeId: "n",
        metadata: { memberId, subtaskId: `subtask-${sequence + 1}`, objective: `Read ${name}.ts` },
      });
      return { runId: "r", memberId, partId: `subtask-${sequence + 1}`, task: "" };
    });
    expect(row(125_000)).toMatch(/2 work · 2m 05s · nothing new for 45s/u);
    expect(linesOf(screenOf(board(), START + 125_000)).join("\n")).toMatch(/nothing new for 45s/u);
    // A long answer may be on its way to them. Its pieces are not told, so nothing here may say that there is none.
    for (const said of [row(125_000), linesOf(screenOf(board(), START + 125_000)).join("\n")])
      expect(said).not.toMatch(/no answer|model for|silent/u);
    // One of them gets an answer: the team as a whole does not wait any more.
    usage(126_000, helpers[0]);
    expect(row(127_000)).not.toContain("nothing new");
    expect(linesOf(screenOf(board(), START + 127_000)).join("\n")).toMatch(/nothing new for 47s/u);
  });

  it("names the one helper there is, says when the team is being put together, and has only numbers for many", () => {
    const one = many(1, 0);
    expect(rowOf(one.boards, one.board(), one.now)).toContain("helper  Mover works");
    one.boards.messageEnded("stopped by you", undefined);
    expect(rowOf(one.boards, one.board(), START + 60_000)).toMatch(
      /^ {2}helper {2}Mover gave no result: you stopped it, .*\/team shows it$/u,
    );
    const done = many(1, 1);
    done.boards.messageEnded("ended", "It is moved.");
    expect(rowOf(done.boards, done.board(), START + 60_000)).toMatch(
      /^ {2}helper {2}Mover is done · 1s +\/team shows it$/u,
    );
    const forming = team();
    forming.to.onTeamWatch({ kind: "forming", at: START, talk: true });
    expect(rowOf(forming.boards, forming.board(), START + 39_000)).toContain(
      "is being put together · 39s",
    );
    const large = many(40, 7, 3);
    expect(rowOf(large.boards, large.board(), large.now)).toContain("7 done, 33 work");
    expect(rowOf(large.boards, large.board(), large.now)).not.toContain("“");
  });
});
