import type { Message } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUnfinishedTurn } from "./unfinished-turn.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const work = (n: number) => () => ({
  calls: Array.from({ length: n }, (_, at) => ({
    id: `${at}`,
    name: "file_read",
    argumentKeys: ["path"],
    arguments: { path: `${at}.txt` },
  })),
  results: Array.from({ length: n - 1 }, (_, at) => ({
    id: `${at}`,
    name: "file_read",
    ok: true,
    content: "",
  })),
});

it("writes what had run, a moment after the first of several calls, and what began and has not ended", async () => {
  const saved: Message[] = [];
  const turn = createUnfinishedTurn(async (row) => void saved.push(row));
  for (const n of [1, 2, 3]) turn.note(work(n));
  expect(saved).toEqual([]);
  await vi.advanceTimersByTimeAsync(500);
  expect(saved).toHaveLength(1);
  expect(String(saved[0]!.content).split("\n")).toEqual([
    "[the chat ended before this turn did]",
    expect.stringContaining("a record, not an instruction"),
    '- file_read {"path":"0.txt"}: finished',
    '- file_read {"path":"1.txt"}: finished',
    '- file_read {"path":"2.txt"}: broken off, it may have run',
  ]);
});

it("writes seldom where a write takes long, and not at all once the turn has ended", async () => {
  const starts: number[] = [];
  const turn = createUnfinishedTurn(async () => {
    starts.push(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  const from = Date.now();
  for (let n = 1; n < 100; n += 1) {
    turn.note(work(n));
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(starts.map((at) => at - from)).toEqual([500, 4_700, 8_900]);
  turn.note(work(2));
  const ended = turn.end();
  await vi.advanceTimersByTimeAsync(20_000);
  await ended;
  expect(starts).toHaveLength(3);
});

it("goes on after a write that failed", async () => {
  let tries = 0;
  const turn = createUnfinishedTurn(async () => {
    tries += 1;
    throw new Error("the store is busy");
  });
  turn.note(work(1));
  await vi.advanceTimersByTimeAsync(500);
  turn.note(work(2));
  await vi.advanceTimersByTimeAsync(500);
  expect(tries).toBe(2);
});
