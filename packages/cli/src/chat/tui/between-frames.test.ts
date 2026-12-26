import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betweenFrames } from "./between-frames.js";

describe("codes between frames", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes at once when the terminal has everything", () => {
    const written: string[] = [];
    betweenFrames({ writableLength: 0 }, () => written.push("mouse on"));
    betweenFrames({}, () => written.push("mouse off"));
    expect(written).toEqual(["mouse on", "mouse off"]);
  });

  it("waits for the rest of a frame, keeps the order, and leaves out what was called off", () => {
    const written: string[] = [];
    const output = { writableLength: 900 };
    betweenFrames(output, () => written.push("mouse off"));
    const callOff = betweenFrames(output, () => written.push("paste on"));
    vi.advanceTimersByTime(100);
    expect(written).toEqual([]);
    callOff();
    output.writableLength = 0;
    betweenFrames(output, () => written.push("mouse on"));
    expect(written).toEqual(["mouse off", "mouse on"]);
    vi.advanceTimersByTime(2_000);
    expect(written).toEqual(["mouse off", "mouse on"]);
  });

  it("does not wait for ever for a terminal that is always behind", () => {
    const write = vi.fn();
    betweenFrames({ writableLength: 900 }, write);
    vi.advanceTimersByTime(900);
    expect(write).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
