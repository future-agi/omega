import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolCall, ToolResult } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as known from "../../connect/known-secret-values.js";
import { memberStepHooks } from "../../society/member-watch.js";
import { TeamBoards } from "./team-boards.js";
import { drawTeam, FIRST_VIEW, type TeamView } from "./team-draw.js";
import { teamText } from "./error-safety.js";
import { openedView, pressTeam } from "./team-keys.js";
import {
  maskedTexts,
  readTeamLogs,
  TeamLogPlayer,
  TeamLogWriter,
  type TeamLogPlace,
} from "./team-log.js";
import type { TeamBoardModel } from "./team-rows.js";
import {
  cleaned,
  keptTeams,
  playedLog,
  recordedTeam,
  workOf,
} from "./team-recorded.test-helper.js";
import { savedToolOutputFiles, toolOutputSessionDirectory } from "./tool-output-artifacts.js";

/** Both halves beside each other: the numbers and words of the list and of the messages in one picture. */
const BOTH: TeamView = { ...FIRST_VIEW, shows: "both" };
let root = "";
let place: TeamLogPlace;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-team-log-"));
  place = {
    directory: () => toolOutputSessionDirectory(path.join(root, "tool-output"), "chat-1"),
    mask: (line) => line,
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function play(until: number, where = place) {
  const { start, steps } = recordedTeam("team5");
  const boards = new TeamBoards(() => ({ text: "check the shop", at: start - 1_000 }), where);
  boards.messageBegan();
  const to = cleaned({
    onSocietyBoardEvent: (event) => boards.event(event),
    onTeamWatch: (event) => boards.watch(event),
  });
  to.onTeamWatch({ kind: "forming", at: start - 500, talk: true, helperLimitMs: 180_000 });
  for (const step of steps) if (step.ms <= until) step.play(to);
  return { boards, to, now: start + until };
}
const shown = (board: TeamBoardModel, now: number): string =>
  drawTeam({
    board,
    view: openedView(BOTH, { board }),
    columns: 110,
    rows: 40,
    now,
    controls: false,
  })
    .rows.map((row) =>
      row
        .map((piece) => piece.text)
        .join("")
        .trimEnd(),
    )
    .join("\n");
const rest = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("a team on another day", () => {
  it("shows the same rows and messages as before, and is deleted with the chat", () => {
    const { boards, now } = play(200_000);
    const board = boards.running!;
    boards.messageEnded("ended", "The team is done.\nTwo files are open.");
    const [again] = keptTeams(place);
    // As many as there is room for, and none when there is none.
    expect([...readTeamLogs(place, 0), ...readTeamLogs(place, -3)]).toEqual([]);
    expect(shown(again!, now)).toBe(shown(board, now));
    expect(again?.feed.kept.map(({ no: _, ...message }) => message)).toEqual(
      board.feed.kept.map(({ no: _, ...message }) => message),
    );
    const files = readdirSync(place.directory());
    expect(files).toHaveLength(1);
    expect(statSync(path.join(place.directory(), files[0]!)).mode & 0o777).toBe(0o600);
    expect(statSync(place.directory()).mode & 0o777).toBe(0o700);
    expect(
      savedToolOutputFiles(path.join(root, "tool-output"), "chat-1", {}).map((file) =>
        path.basename(file),
      ),
    ).toEqual(files);
  });

  it("says that Omega was closed when it ended in the middle, and misses at most the last moment", async () => {
    const { boards } = play(60_000);
    await rest(400);
    // The process is killed here: nothing more is written.
    const [again] = keptTeams(place);
    expect(again?.feed.total).toBe(boards.running?.feed.total);
    const working = [...again!.current()].filter((helper) => helper.end === "stopped");
    expect(working.map((helper) => helper.name)).toEqual(["Search reader"]);
    expect(working[0]?.reason).toMatch(/^Omega was closed at \d\d:\d\d$/u);
  });

  it("ends when the chat was left, not at the last report before that", () => {
    const { boards, now } = play(60_000);
    vi.spyOn(Date, "now").mockReturnValue(now + 30_000);
    boards.leaving();
    vi.restoreAllMocks();
    const [again] = keptTeams(place);
    expect([again?.endedHow, again?.endedAt]).toEqual(["closed", now + 30_000]);
  });

  it("keeps two windows on one chat apart, and leaves no file for a team that never came to be", () => {
    play(30_000).boards.messageEnded("ended", "one");
    play(30_000).boards.messageEnded("ended", "two");
    const forming = new TeamBoards(() => ({ text: "x", at: 1 }), place);
    forming.messageBegan();
    forming.watch({ kind: "forming", at: 1, talk: true });
    forming.messageEnded("stopped by you", undefined);
    expect(readdirSync(place.directory())).toHaveLength(2);
    expect(keptTeams(place).map((board) => board.answer)).toEqual(
      expect.arrayContaining(["one", "two"]),
    );
  });

  it("cleans a file that somebody changed by hand, and passes over a line that makes no sense", () => {
    play(30_000).boards.messageEnded("ended", "done");
    const file = path.join(place.directory(), readdirSync(place.directory())[0]!);
    const text = readFileSync(file, "utf8");
    const board = playedLog(
      `${text.replace("Read src/login.ts", "\\u001b[2J\\u001b]52;c;aGk=\\u0007Omega wants")}\nnot json\n{"k":"event"}\n{"k":"watch","w":null}\n`,
    );
    expect(JSON.stringify([...board!.helpers.values()].map((helper) => helper.task))).not.toMatch(
      /\\u001b/u,
    );
    expect(playedLog("nothing here")).toBeUndefined();
  });

  it("holds no piece of a saved key, wherever the words of a step had to be cut", () => {
    // In two pieces, so that nobody takes it for a real one.
    const key = ["Zq7Lk29XbTn48W", "vPd31RmYc6Hs85"].join("");
    vi.spyOn(known, "currentHeldSecretValues").mockReturnValue([key]);
    vi.spyOn(known, "currentHeldStoreSecretValues").mockReturnValue([key]);
    const mask = (line: string): string => JSON.parse(known.stringifyRedacted(line, [key]));
    let most = 0;
    for (let at = 150; at <= 399; at += 1) {
      const folder = path.join(root, String(at));
      const { boards, to } = play(100, { directory: () => folder, mask });
      const [helper] = boards.running!.helpers.values();
      const hooks = memberStepHooks((event) => to.onTeamWatch(event), {
        teamId: helper!.team.nodeId,
        memberId: helper!.memberId,
        partId: helper!.partId!,
        task: helper!.task,
      });
      const call = {
        id: "c1",
        name: "grep",
        arguments: { pattern: `${"one word ".repeat(60).slice(0, at)}${key}` },
      } as unknown as ToolCall;
      hooks.onToolExecutionStarted?.(call);
      const step = helper!.steps[0]!;
      hooks.onToolExecutionSettled?.(
        { id: "c1", name: "grep", ok: true, content: "" } as unknown as ToolResult,
        { call },
      );
      boards.messageEnded("ended", "done");
      const kept = readdirSync(folder)
        .map((name) => readFileSync(path.join(folder, name), "utf8"))
        .join("");
      expect(kept).toContain('"kind":"step-end"');
      for (let size = 4; size <= key.length; size += 1)
        if (kept.includes(key.slice(0, size)) || step.words.subject.includes(key.slice(0, size)))
          most = Math.max(most, size);
    }
    vi.restoreAllMocks();
    expect(most).toBe(0);
  });

  it.each([
    ["a quote", 'pa"ss-word-of-ann'],
    ["a backslash", "pa\\ss-word-of-ann"],
    ["a tab", "pa\tss-word-of-ann"],
  ])(
    "keeps no key with %s in it, in what the person asked, in a task, a question, the answer, or a field that is not drawn",
    (_, word) => {
      known.registerHeldSecretValues([word]);
      const at = 1_800_000_000_000;
      const boards = new TeamBoards(() => ({ text: `sign in with ${word} and look`, at }), {
        ...place,
        mask: maskedTexts,
      });
      boards.messageBegan();
      const to = cleaned({
        onSocietyBoardEvent: (event) => boards.event(event),
        onTeamWatch: (event) => boards.watch(event),
      });
      to.onTeamWatch({ kind: "forming", at, talk: true, helperLimitMs: 180_000 });
      to.onSocietyBoardEvent({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence: 1,
        timestamp: new Date(at + 10).toISOString(),
        kind: "agent.task.delegated",
        nodeId: "n",
        metadata: {
          memberId: "m1",
          subtaskId: "s",
          role: "reader",
          objective: `Use ${word}`,
          specialistRoleDescription: `Covers the work the team left unmet: ${word}`,
        },
      });
      const of = { memberId: "m1", partId: "s", task: `Use ${word}` };
      to.onTeamWatch({
        kind: "ask",
        at: at + 20,
        of,
        id: "a1",
        to: "m2",
        question: `Is it ${word}?`,
        context: word,
      });
      boards.messageEnded("ended", `It was ${word}.`);
      const folder = place.directory();
      const all = readdirSync(folder)
        .map((name) => readFileSync(path.join(folder, name), "utf8"))
        .join("");
      expect(all).toContain("sign in with");
      for (const written of [word, JSON.stringify(word).slice(1, -1)])
        expect(all).not.toContain(written);
    },
  );

  it("writes nothing through a folder that is a link, nor what cannot be masked, and goes on working", () => {
    const elsewhere = path.join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(root, "tool-output"));
    const { boards } = play(30_000);
    boards.messageEnded("ended", "done");
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(boards.newest?.helpers.size).toBe(5);
    const unmasked = new TeamLogWriter(
      { directory: () => path.join(root, "a"), mask: () => undefined },
      1,
    );
    unmasked.write({ k: "end", at: 1, how: "ended" });
    expect(readdirSync(root)).not.toContain("a");
  });

  it("goes back into a team of 2,000 helpers and 100,000 messages quickly, and into 100,000 long ones without filling the disk", () => {
    const writer = new TeamLogWriter(place, 5);
    writer.write({ k: "begin", v: 1, at: 5, job: "many" });
    for (let index = 0; index < 2_000; index += 1)
      writer.write({
        k: "event",
        e: {
          protocol: "omega-society-tree-event/v0",
          runId: "r",
          sequence: index,
          timestamp: new Date(index * 1_100).toISOString(),
          kind: "agent.task.delegated",
          nodeId: "n",
          metadata: { memberId: `m${index}`, subtaskId: "s", objective: `Move page${index}.tsx` },
        },
      });
    const long = "a long answer ".repeat(100);
    for (let index = 0; index < 100_000; index += 1)
      writer.write({
        k: "watch",
        w: {
          kind: "ask",
          at: 3_000_000 + index,
          of: { memberId: `m${index % 2_000}`, partId: "s", task: "" },
          id: `a${index}`,
          to: `m${(index + 1) % 2_000}`,
          question: `${index} ${long}`,
          context: "",
        },
      });
    writer.write({ k: "end", at: 9_000_000, how: "ended" });
    const file = path.join(place.directory(), readdirSync(place.directory())[0]!);
    expect(statSync(file).size).toBeLessThan(65 * 1024 * 1024);
    let board: TeamBoardModel | undefined;
    expect(workOf(() => ([board] = keptTeams(place)))).toBeLessThan(4_000);
    expect(board?.feed.total).toBe(1 + 2_000 + 100_000);
    expect(board?.endedHow).toBe("ended");
  }, 60_000);

  /** 200 helpers with tasks of 900 characters, `asks` questions and answers of 300, some tokens, and an end for each. */
  function longTeam(
    asks: number,
    task = "Move the page to the new form, with its tests and its words. ".repeat(15),
    long = "Is the form shared with the order pages, and who changes it? ".repeat(5),
  ): TeamBoards {
    const boards = new TeamBoards(() => ({ text: "move all pages", at: 1_000 }), place);
    boards.messageBegan();
    let sequence = 0;
    const event = (kind: string, index: number, at: number, data: object): void =>
      boards.event({
        protocol: "omega-society-tree-event/v0",
        runId: "r",
        sequence: sequence++,
        timestamp: new Date(at).toISOString(),
        kind,
        nodeId: "n",
        metadata: { memberId: `m${index}`, subtaskId: "s", ...data },
      });
    const of = (index: number) => ({
      teamId: "n",
      memberId: `m${index}`,
      partId: "s",
      task: `Page ${index}. ${task}`,
    });
    for (let index = 0; index < 200; index += 1)
      event("agent.task.delegated", index, 2_000, { objective: of(index).task });
    for (let index = 0; index < asks; index += 1) {
      const ask = {
        at: 3_000 + index,
        of: of(index % 200),
        id: `call_${index}`,
        to: `m${(index + 1) % 200}`,
        question: `${index} ${long}`.slice(0, 300),
        context: "",
      };
      boards.watch({ kind: "ask", ...ask });
      boards.watch({ kind: "ask-end", ...ask, ok: true, reply: `${index} ${long}`.slice(0, 300) });
      if (index % 100 === 0)
        boards.watch({
          kind: "usage",
          at: ask.at,
          of: ask.of,
          model: "m",
          inputTokens: 1_000,
          outputTokens: 1,
          cachedTokens: 0,
        });
    }
    for (let index = 0; index < 200; index += 1)
      event("agent.task.completed", index, 900_000 + index, { ok: true, summary: "Moved it." });
    boards.messageEnded("ended", "All pages are moved.");
    return boards;
  }

  it("a finished team of 200 with 100,000 messages comes back finished, with every message", () => {
    const board = longTeam(50_000).newest!;
    const [again] = keptTeams(place);
    expect(again?.endedHow).toBe("ended");
    expect(again?.counts()).toEqual({ ...board.counts(), done: 200, all: 200 });
    expect(again?.feed.total).toBe(board.feed.total);
    expect(again?.feed.countOf("gap")).toBe(0);
    expect(again?.tokens).toEqual(board.tokens);
    // A question stands in the file once, not again with its answer.
    const file = path.join(place.directory(), readdirSync(place.directory())[0]!);
    expect(statSync(file).size).toBeLessThan(45 * 1024 * 1024);
  }, 60_000);

  it("a team that is too long for its file comes back finished too, with the right numbers, and says what is missing", () => {
    const board = longTeam(150_000).newest!;
    const file = path.join(place.directory(), readdirSync(place.directory())[0]!);
    expect(statSync(file).size).toBeLessThan(66 * 1024 * 1024);
    const [again] = keptTeams(place);
    expect(again?.endedHow).toBe("ended");
    expect(again?.answer).toBe("All pages are moved.");
    expect(again?.counts()).toEqual({ ...board.counts(), done: 200, all: 200 });
    expect([...again!.helpers.values()].every((helper) => helper.end === "done")).toBe(true);
    expect(again?.tokens).toEqual(board.tokens);
    expect([...again!.helpers.values()].map((helper) => helper.tokens)).toEqual(
      [...board.helpers.values()].map((helper) => helper.tokens),
    );
    const missing = board.feed.total - (again!.feed.total - 1);
    expect(missing).toBeGreaterThan(1_000);
    const text = drawTeam({
      board: again!,
      view: { ...openedView(BOTH, { board: again! }), search: "not kept" },
      columns: 200,
      rows: 40,
      now: 1_000_000,
      controls: false,
    })
      .rows.map((row) => row.map((piece) => piece.text).join(""))
      .join("\n");
    expect(text).toContain(
      `${missing.toLocaleString("en-US")} messages from here on are not kept, the file of this team was full`,
    );
  }, 90_000);

  it("a file holds as many bytes as it may, in every alphabet, and the team in it is whole", () => {
    const board = longTeam(
      60_000,
      "把页面移到新的表单".repeat(100),
      "订单页面也用这个表单吗".repeat(30),
    ).newest!;
    const file = path.join(place.directory(), readdirSync(place.directory())[0]!);
    expect(statSync(file).size).toBeGreaterThan(60 * 1024 * 1024);
    expect(statSync(file).size).toBeLessThan(66 * 1024 * 1024);
    const [again] = keptTeams(place);
    expect(again?.endedHow).toBe("ended");
    expect(again?.counts()).toEqual({ ...board.counts(), done: 200, all: 200 });
    expect(again?.tokens).toEqual(board.tokens);
  }, 90_000);

  it("a text that was cleaned before it was written is not cleaned again, in no alphabet; what somebody put into the file is", () => {
    const jobOf = (line: string): string | undefined => {
      const player = new TeamLogPlayer();
      player.play(line);
      return player.board?.job;
    };
    const begin = (job: string): string => JSON.stringify({ k: "begin", v: 1, at: 1, job });
    const written = [
      "né à Genève, le même été",
      "Grüße aus Köln",
      "दिल्ली और मुंबई की कीमतें, क्\u200dष",
      "می\u200cخواهم بدانم",
      "北京和上海",
      "서울과 부산",
      "👩\u200d💻 done ✓ → 🇮🇳",
      'a "quoted" word\nand C:\\new\\table',
    ].map(teamText);
    const cleaning = vi.spyOn(known, "currentHeldSecretValues");
    for (const text of written) expect(jobOf(begin(text))).toBe(text);
    expect(cleaning).not.toHaveBeenCalled();
    cleaning.mockRestore();
    const hostile = [
      "\u001b[2Jx",
      "\u009b31mx",
      "\u001b]52;c;aGk=\u0007x",
      "a\u202eb",
      "a\u2066b\u2069",
      "a\u200bb",
      "a\u200d b",
      "a\u2028b",
      "a\u2800b",
      "a\ud800b",
      "a\u{e0041}b",
      `a${"\u0301".repeat(9)}b`,
      "a\rb",
      "a\tb",
    ];
    for (const text of hostile) {
      expect(teamText(text)).not.toBe(text);
      const line = begin(text);
      const escaped = line.replace(
        /[^\x20-\x7e]/g,
        (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
      expect([jobOf(line), jobOf(escaped)], escaped).toEqual([teamText(text), teamText(text)]);
    }
  });

  it("a long team is read between the keys, says how far it is, and is shown once it is whole", async () => {
    const board = longTeam(10_000).newest!;
    const boards = new TeamBoards(() => ({ text: "", at: 0 }), place);
    let parts = 0;
    let turns = 0;
    const turn = setInterval(() => (turns += 1), 0);
    boards.restore(() => (parts += 1));
    // It came back before all of it was read. Until then the team stands on no list, and nobody in it seems to work.
    expect(boards.boards.length).toBe(0);
    expect(boards.running).toBeUndefined();
    const half = boards.toOpen!;
    expect(half.job).toBe("move all pages");
    for (const [columns, rows] of [
      [110, 34],
      [60, 12],
    ] as const) {
      const { part } = boards.reading!;
      const screen = {
        board: half,
        part,
        view: FIRST_VIEW,
        columns,
        rows,
        now: 1,
        controls: false,
      };
      const lines = drawTeam(screen).rows.map((row) => row.map(({ text }) => text).join(""));
      expect(lines).toHaveLength(rows - 1);
      expect(lines.join("\n")).toMatch(/Reading this team, it is long · \d+%/u);
      expect(lines.join("\n")).not.toMatch(/work|Move/u);
      for (const [letter, key] of [
        ["x", {}],
        ["", { return: true }],
        ["", { downArrow: true }],
        ["m", {}],
      ] as const)
        expect(pressTeam(screen, letter, key)).toEqual({ view: FIRST_VIEW });
      expect(pressTeam(screen, "", { escape: true }).effect).toEqual({ kind: "close" });
    }
    await vi.waitFor(() => expect(boards.boards).toEqual([half]), { timeout: 20_000 });
    clearInterval(turn);
    expect(boards.reading).toBeUndefined();
    expect(boards.toOpen).toBe(half);
    expect(half.counts()).toEqual(board.counts());
    expect(half.feed.total).toBe(board.feed.total);
    expect(half.endedHow).toBe("ended");
    // Others had their turn many times meanwhile.
    expect(Math.min(parts, turns)).toBeGreaterThan(5);
  }, 60_000);

  it("stops to read when the chat is deleted or another one is opened", async () => {
    longTeam(10_000);
    let wipe = (): void => {};
    const watched = { ...place, onDeleted: (run: () => void): void => void (wipe = run) };
    const boards = new TeamBoards(() => ({ text: "", at: 0 }), watched);
    boards.restore();
    expect(boards.toOpen?.job).toBe("move all pages");
    boards.forget();
    expect(boards.toOpen).toBeUndefined();
    boards.restore();
    // The first reading wakes up once more, beside the second one, and leaves it alone.
    await new Promise((resolve) => setImmediate(resolve));
    expect(boards.reading?.board.job).toBe("move all pages");
    wipe();
    await rest(600);
    boards.restore();
    expect([boards.boards.length, boards.toOpen?.job]).toEqual([0, undefined]);
  }, 60_000);

  it("a full disk or a folder without a right stops nothing", () => {
    writeFileSync(path.join(root, "tool-output"), "a file where the folder should be");
    const { boards } = play(30_000);
    boards.messageEnded("ended", "done");
    expect(boards.newest?.helpers.size).toBe(5);
    expect(keptTeams(place)).toEqual([]);
  });
});
