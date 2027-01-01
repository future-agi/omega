import { afterEach, expect, it, vi } from "vitest";
import { loopTurn } from "../../loop-turn.js";
import { patternsAhead } from "./patterns-ahead.js";

afterEach(() => void vi.useRealTimers());

it("each use has a turn of the event loop of its own, and one that fails stops nothing", async () => {
  let turn = 0;
  let counts = true;
  const next = (): void => {
    turn += 1;
    if (counts) setImmediate(next);
  };
  setImmediate(next);
  const at: number[] = [];
  await patternsAhead([
    () => at.push(turn),
    () => {
      throw new Error("no");
    },
    () => at.push(turn),
  ]);
  counts = false;
  expect(at).toHaveLength(2);
  expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(2);
});

it("a turn does not wait for a clock that a test has stopped, and data that waits is read in it", async () => {
  vi.useFakeTimers();
  await loopTurn();
  vi.useRealTimers();
  const { readFile } = await import("node:fs");
  let isRead = false;
  readFile("/dev/null", () => {
    isRead = true;
  });
  for (let turns = 0; turns < 200 && !isRead; turns += 1) await loopTurn();
  expect(isRead).toBe(true);
});
