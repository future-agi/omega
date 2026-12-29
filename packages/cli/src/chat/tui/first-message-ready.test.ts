import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as helpers from "../approval-orchestration.js";
import { getReadyForFirstMessage, wordPieces } from "./first-message-ready.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("getting ready for the first message", () => {
  it("reads everyday sentences with the functions of a message, and no words of a person", async () => {
    const asked = vi.spyOn(helpers, "helpersRequested");
    getReadyForFirstMessage({ isOver: () => false });
    expect(asked).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(asked.mock.calls.map(([text]) => text)).toEqual([
      "What does this project do, and how do I run its tests?",
      "Please fix the bug in src/app.ts, then run the tests again.",
      "What does this project do, and how do I run its tests?",
      "Please fix the bug in src/app.ts, then run the tests again.",
    ]);
  });

  it("does one piece at a time, so that a pressed key does not wait for all of them", async () => {
    const done: string[] = [];
    getReadyForFirstMessage({
      isOver: () => false,
      more: [() => done.push("a"), () => done.push("b")],
      pauseMs: 10,
    });
    // The clock of a test counts the turn behind each pause as one more millisecond.
    await vi.advanceTimersByTimeAsync(11 * (wordPieces().length + 1));
    expect(done).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(11);
    expect(done).toEqual(["a", "b"]);
  });

  it("does nothing within a moment after a key, and goes on when the typing rests", async () => {
    const done: string[] = [];
    let key = Date.now();
    getReadyForFirstMessage({
      isOver: () => false,
      more: [() => done.push("last")],
      pauseMs: 10,
      inputAt: () => key,
    });
    const asked = vi.spyOn(helpers, "helpersRequested");
    for (let letters = 0; letters < 30; letters += 1) {
      await vi.advanceTimersByTimeAsync(80);
      key = Date.now();
    }
    expect(asked).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(asked).toHaveBeenCalledTimes(4);
    expect(done).toEqual(["last"]);
  });

  it("stops when a message is on its way, and goes on after a piece that fails", async () => {
    let over = false;
    const done: string[] = [];
    getReadyForFirstMessage({
      isOver: () => over,
      more: [
        () => {
          throw new Error("no");
        },
        () => done.push("after the failure"),
        () => (over = true),
        () => done.push("too late"),
      ],
    });
    await vi.runAllTimersAsync();
    expect(done).toEqual(["after the failure"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
