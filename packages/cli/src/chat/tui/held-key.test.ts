import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIRST_REPEAT_MS, keyRuns, REPEAT_MS } from "./held-key.js";

const ENTER = "\r";

describe("which presses are one held key", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const pass = (ms: number): void => void vi.advanceTimersByTime(ms);
  const watch = () => {
    const emitter = new EventEmitter();
    const runs = keyRuns(emitter);
    return { runs, press: (event: string): void => void emitter.emit("input", event) };
  };

  it("sees a key before the handlers that were there first", () => {
    const emitter = new EventEmitter();
    const seen: unknown[] = [];
    emitter.on("input", () => seen.push(keyRuns(emitter).current()?.presses));
    keyRuns(emitter);
    emitter.emit("input", ENTER);
    expect(seen).toEqual([1]);
    expect(emitter.listenerCount("input")).toBe(2);
  });

  it("is one run from the press through every repeat, and ends with a pause", () => {
    const { runs, press } = watch();
    press(ENTER);
    const run = runs.current();
    pass(FIRST_REPEAT_MS - 1);
    press(ENTER);
    for (let repeat = 0; repeat < 100; repeat += 1) {
      pass(33);
      press(ENTER);
    }
    expect(runs.current()).toBe(run);
    pass(REPEAT_MS);
    expect(runs.current()).toBeUndefined();
    press(ENTER);
    expect(runs.current()).not.toBe(run);
    pass(FIRST_REPEAT_MS);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not take the time in which the app was busy for a pause", () => {
    const { runs, press } = watch();
    press(ENTER);
    const run = runs.current();
    vi.setSystemTime(Date.now() + 10_000);
    press(ENTER);
    expect(runs.current()).toBe(run);
  });

  it.each([
    ["another key", "x"],
    ["an arrow", "\u001b[B"],
    ["Esc", "\u001b"],
    ["its release", "\u001b[13;1:3u"],
    ["text that ends with it", "yes\r"],
  ])("ends with %s", (_, event) => {
    const { runs, press } = watch();
    press(ENTER);
    const run = runs.current();
    press(event);
    press(ENTER);
    expect(runs.current()).not.toBe(run);
  });

  it.each([
    ["a mouse report", "\u001b[<35;10;5M"],
    ["a focus report", "\u001b[I"],
    ["an answer of the terminal", "\u001b[?1;2c"],
    ["a paste mark", "\u001b[200~"],
    ["the release of another key", "\u001b[97;1:3u"],
  ])("goes on after %s", (_, event) => {
    const { runs, press } = watch();
    press(ENTER);
    const run = runs.current();
    press(event);
    expect(runs.current()).toBe(run);
  });

  it("knows Enter in every form a terminal sends, and a repeat the terminal names", () => {
    const { runs, press } = watch();
    press("\u001b[13u");
    const run = runs.current();
    press("\r\r");
    press("\u001b\r");
    expect(runs.current()).toBe(run);
    expect(run?.presses).toBe(4);
    press("\u001b[13;1:2u");
    expect(runs.current()).toMatchObject({ key: "enter", repeat: true });
  });
});
