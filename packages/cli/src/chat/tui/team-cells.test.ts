import { describe, expect, it } from "vitest";
import { cells, wrap } from "./team-cells.js";
import { TeamBoards } from "./team-boards.js";
import { drawTeam, FIRST_VIEW, type TeamView } from "./team-draw.js";
import { openedView } from "./team-keys.js";
import { cleaned } from "./team-recorded.test-helper.js";

const CHINESE = "登录页面没有检查输入的地址也没有限制尝试的次数邮件代码只去掉空格然后发送";
const JSON_LINE = '{"id":12345,"name":"Crème","price":19.99,"tags":["a","b"],"next":null},';
const repeat = (text: string, chars: number): string =>
  text.repeat(Math.ceil(chars / text.length)).slice(0, chars);

describe("the rows of a text", () => {
  it("breaks at spaces, breaks a word that is longer than the row, and keeps empty lines", () => {
    expect(wrap("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrap("a\n\n  b", 10)).toEqual(["a", "", "  b"]);
    expect(wrap("see abcdefghijkl now", 5)).toEqual(["see", "abcde", "fghij", "kl", "now"]);
    expect(wrap("登录页面 ok", 5)).toEqual(["登录", "页面", "ok"]);
    expect(wrap("Cre\u0301me bru\u0302le\u0301e", 5)).toEqual([
      "Cre\u0301me",
      "bru\u0302le\u0301",
      "e",
    ]);
    expect(wrap("one two three four", 7, 2)).toEqual(["one two", "three …"]);
    expect(wrap("", 7)).toEqual([""]);
    expect(wrap(`${"x".repeat(9)}  ${"y".repeat(3)}`, 4)).toEqual(["xxxx", "xxxx", "x", "yyy"]);
  });

  it("is never wider than the row and loses no letter, whatever the text", () => {
    // A family can take eight cells: a terminal that does not join it draws four people.
    for (const text of [
      CHINESE,
      JSON_LINE,
      "a b  c d 👩‍👩‍👧‍👦👩‍👩‍👧‍👦 שלום עולם",
      `${CHINESE} and ${JSON_LINE}`,
    ])
      for (let width = 8; width < 40; width += 1) {
        const rows = wrap(repeat(text, 600), width);
        expect(rows.every((row) => cells(row) <= width)).toBe(true);
        expect(rows.join("").replace(/\s/gu, "")).toBe(repeat(text, 600).replace(/\s/gu, ""));
      }
  });

  it("takes time with the length of the text, not with its square, and none the second time", () => {
    /** The quickest of five: a busy machine only makes a run slower. */
    const took = (make: (run: number) => void): number =>
      Math.min(
        ...Array.from({ length: 5 }, (_, run) => {
          const began = performance.now();
          make(run);
          return performance.now() - began;
        }),
      );
    for (const text of [CHINESE, JSON_LINE]) {
      const short = took((run) => wrap(`${run}${repeat(text, 4_000)}`, 58));
      const long = took((run) => wrap(`${run}${repeat(text, 32_000)}`, 58));
      // Eight times the text: eight times the time, not sixty-four.
      expect(long).toBeLessThan(24 * Math.max(short, 0.5));
      const again = repeat(text, 32_000);
      const rows = wrap(again, 58);
      expect(wrap(again, 58)).toBe(rows);
      expect(wrap(again, 40)).not.toBe(rows);
    }
  });
});

describe("a board with long texts without spaces", () => {
  it("draws a message, a helper, a step and the list each in a moment", () => {
    for (const text of [
      Array.from({ length: 100 }, () => repeat(CHINESE, 300)).join("\n"),
      repeat(JSON_LINE, 31_000),
    ]) {
      const start = Date.parse("2026-12-25T10:00:00.000Z");
      const boards = new TeamBoards(() => ({ text: "check the shop", at: start }));
      boards.messageBegan();
      const to = cleaned({
        onSocietyBoardEvent: (event) => boards.event(event),
        onTeamWatch: (event) => boards.watch(event),
      });
      const of = { teamId: "n", memberId: "m1", partId: "s", task: "" };
      const event = (sequence: number, kind: string, data: object): void =>
        to.onSocietyBoardEvent({
          protocol: "omega-society-tree-event/v0",
          runId: "r",
          sequence,
          timestamp: new Date(start + sequence).toISOString(),
          kind,
          nodeId: "n",
          metadata: { memberId: "m1", subtaskId: "s", ...data },
        });
      event(0, "agent.task.delegated", { objective: "Read data.json" });
      const step = { at: start, of, id: "c", words: { doing: "a", did: "a", subject: "x" } };
      to.onTeamWatch({ kind: "step", ...step });
      to.onTeamWatch({ kind: "step-end", ...step, ok: true, output: text });
      to.onTeamWatch({ kind: "result", at: start, of, text });
      event(1, "agent.task.completed", { ok: true, summary: text.slice(0, 200) });
      const board = boards.running!;
      const { no } = board.feed.kept.at(-1)!;
      const first = openedView({ ...FIRST_VIEW, shows: "both" }, { board });
      const helper = { kind: "helper" as const, id: "h1" };
      const views: readonly TeamView[] = [
        first,
        { ...first, chosen: "h1", reader: helper },
        { ...first, chosen: "h1", reader: { ...helper, step: "c", scroll: 0 } },
        { ...first, half: "messages", message: no, reader: { kind: "message", no, scroll: 0 } },
      ];
      for (const view of views) {
        const began = performance.now();
        // One second of a team that works.
        for (let picture = 0; picture < 8; picture += 1)
          drawTeam({ board, view, columns: 110, rows: 34, now: start + 1_000, controls: false });
        expect(performance.now() - began).toBeLessThan(500);
      }
    }
  });
});
