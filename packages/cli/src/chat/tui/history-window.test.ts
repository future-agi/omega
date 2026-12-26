import { describe, expect, it } from "vitest";
import { COMPACT_SUMMARY_HEADER } from "../auto-compaction.js";
import {
  liveHistoryContext,
  liveHistoryTrimStart,
  MAX_LIVE_HISTORY_MESSAGES,
  roomForHistory,
  rowsLeftBehind,
} from "./history-window.js";
import { estimateContextTokens, type Message } from "@omega/core";

const turn = (index: number): Message[] => [
  { role: "user", content: `question ${index}` },
  { role: "assistant", content: `answer ${index}` },
];

describe("live history window", () => {
  it("keeps the newest complete turn at the bounded limit", () => {
    const history = Array.from({ length: 50 }, (_, index) => turn(index)).flat();
    const start = liveHistoryTrimStart(history, 10);
    expect(history.slice(start)).toEqual(history.slice(-10));
    expect(history[start]?.role).toBe("user");
  });

  it("does not split a turn when a tool row sits before the next user turn", () => {
    const history: Message[] = [
      ...turn(0),
      { role: "tool", content: "tool output" },
      { role: "assistant", content: "tool answer" },
      ...turn(1),
      ...turn(2),
    ];
    const start = liveHistoryTrimStart(history, 5);
    expect(history.slice(start).map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  });

  it("uses the default bound", () => {
    expect(
      liveHistoryTrimStart(
        Array.from({ length: MAX_LIVE_HISTORY_MESSAGES + 1 }, () => ({
          role: "user",
          content: "x",
        })),
      ),
    ).toBe(1);
  });

  it("moves its start in steps where the vendor caches the conversation, and never shows less", () => {
    const history: Message[] = [];
    const starts: number[] = [];
    for (let index = 0; index < 120; index += 1) {
      history.push(...turn(index));
      const start = liveHistoryTrimStart(history, undefined, true);
      expect(start).toBeLessThanOrEqual(liveHistoryTrimStart(history));
      expect(history.length - start).toBeLessThan(1.5 * MAX_LIVE_HISTORY_MESSAGES);
      starts.push(start);
    }
    // 240 rows: the start moved five times, not with each of the last 88 messages.
    expect([...new Set(starts)]).toEqual([0, 32, 64, 96, 128, 160]);
  });

  /** Messages of about 500 tokens each, one row for the question and one for the answer. */
  const long = (turns: number, chars = 2_000): Message[] =>
    Array.from({ length: turns }, (_, index) => turn(index))
      .flat()
      .map((message) => ({ ...message, content: `${message.content} ${"x".repeat(chars)}` }));

  it.each([
    [1_000_000, true, 120_000],
    [200_000, true, 100_000],
    [1_000_000, false, 30_000],
    [16_000, true, 8_000],
    [16_000, false, 8_000],
  ])("has room beside a window of %i tokens (cached: %s): %i", (window, isCached, tokens) => {
    expect(roomForHistory(window, isCached)).toMatchObject({ tokens, inSteps: isCached });
  });

  it.each([true, false])("takes no more than instructions and tools leave of a small window (cached: %s)", (isCached) => {
    const room = roomForHistory(16_000, isCached, 8_000);
    expect(room.tokens).toBe(4_800);
    expect(roomForHistory(32_000, isCached, 28_000).tokens).toBe(0);
    for (const chars of [40, 300, 2_000]) {
      const all = long(100, chars);
      for (let rows = 2; rows <= all.length; rows += 2) {
        const history = all.slice(0, rows);
        const view = liveHistoryContext(history, room);
        const isSmall = estimateContextTokens(view) <= room.tokens;
        expect(isSmall || view.length <= MAX_LIVE_HISTORY_MESSAGES).toBe(true);
        expect(view.length).toBeGreaterThanOrEqual(liveHistoryContext(history).length);
      }
    }
  });

  it("sends no more rows than before where nothing says how large the window is", () => {
    const history = Array.from({ length: 100 }, (_, index) => turn(index)).flat();
    for (const isCached of [true, false])
      for (let rows = 2; rows <= history.length; rows += 2)
        expect(liveHistoryContext(history.slice(0, rows), roomForHistory(undefined, isCached))).toEqual(
          liveHistoryContext(history.slice(0, rows)),
        );
  });

  it("takes a letter of Chinese for most of a token", () => {
    const history = Array.from({ length: 100 }, (_, index) => turn(index))
      .flat()
      .map((message) => ({ ...message, content: "订单".repeat(300) }));
    // 600 letters a row, about 450 tokens: 90,000 in all, and half of the window is 64,000.
    const start = rowsLeftBehind(history, roomForHistory(128_000, true));
    expect(start).toBeGreaterThan(50);
    expect(start).toBeLessThan(100);
  });

  it("sends the whole chat while it fits, however many messages it has", () => {
    const history = Array.from({ length: 400 }, (_, index) => turn(index)).flat();
    for (const isCached of [true, false])
      expect(liveHistoryContext(history, roomForHistory(200_000, isCached))).toEqual(history);
  });

  it("leaves the oldest behind above the room, a quarter of it at once", () => {
    const room = roomForHistory(1_000_000, true);
    const all = long(300);
    const starts: number[] = [];
    for (let rows = 2; rows <= all.length; rows += 2) {
      const history = all.slice(0, rows);
      const start = rowsLeftBehind(history, room);
      const sent = estimateContextTokens(history.slice(start));
      expect(sent).toBeLessThanOrEqual(room.tokens);
      if (start > 0) {
        expect(sent).toBeGreaterThan(0.7 * room.tokens);
        expect(history[start]?.role).toBe("user");
      }
      starts.push(start);
    }
    // About 300,000 tokens in 600 rows: the start moved seven times.
    expect(new Set(starts).size).toBe(8);
  });

  it.each([true, false])("never sends fewer rows than the bound by rows (cached: %s)", (isCached) => {
    for (const window of [16_000, 200_000])
      for (const turns of [10, 33, 60, 200]) {
        const history = long(turns, 20_000);
        const start = rowsLeftBehind(history, roomForHistory(window, isCached));
        expect(start).toBeLessThanOrEqual(liveHistoryTrimStart(history));
        if (turns <= 32) expect(start).toBe(0);
      }
  });

  it("returns a bounded model view without mutating the complete transcript", () => {
    const history = Array.from({ length: 40 }, (_, index) => turn(index)).flat();
    const view = liveHistoryContext(history, 10);
    expect(history).toHaveLength(80);
    expect(view).toEqual(history.slice(-10));
  });

  it("keeps an earlier compaction summary in the bounded model view", () => {
    const history: Message[] = [
      { role: "user", content: `${COMPACT_SUMMARY_HEADER}\nolder context` },
      ...Array.from({ length: 40 }, (_, index) => turn(index)).flat(),
    ];
    const view = liveHistoryContext(history, 10);
    expect(view[0]?.content).toContain(COMPACT_SUMMARY_HEADER);
    expect(view.slice(1)).toEqual(history.slice(-10));
    expect(history).toHaveLength(81);
  });

  it("does not treat a steer row as the start of a conversational turn", () => {
    const history: Message[] = [
      { role: "user", content: "original question" },
      { role: "assistant", content: "original answer" },
      {
        role: "user",
        content: "[tool convergence guard] keep going",
        metadata: { omegaSyntheticTurn: "steering" },
      },
      { role: "assistant", content: "continued answer" },
      ...turn(1),
    ];
    expect(liveHistoryTrimStart(history, 4)).toBe(4);
    expect(liveHistoryContext(history, 4)).toEqual(history.slice(4));
  });
});
