import { describe, expect, it } from "vitest";
import { createKillRing, kill, yankLatest, DEFAULT_KILL_RING_MAX } from "./kill-ring.js";

describe("kill-ring (W4-06 — pure Emacs-style ring buffer)", () => {
  it("starts empty; yankLatest on an empty ring is undefined", () => {
    const ring = createKillRing();
    expect(ring.entries).toEqual([]);
    expect(ring.max).toBe(DEFAULT_KILL_RING_MAX);
    expect(yankLatest(ring)).toBeUndefined();
  });

  it("a cut becomes the newest entry and the next yank returns it", () => {
    const ring = kill(createKillRing(), "hello");
    expect(ring.entries).toEqual(["hello"]);
    expect(yankLatest(ring)).toBe("hello");
  });

  it("newer cuts shadow older ones (newest-first ordering)", () => {
    let ring = createKillRing();
    ring = kill(ring, "first");
    ring = kill(ring, "second");
    expect(ring.entries).toEqual(["second", "first"]);
    expect(yankLatest(ring)).toBe("second");
  });

  it("an empty cut is ignored (an at-EOL ⌃K never shadows a real entry)", () => {
    let ring = kill(createKillRing(), "keep me");
    ring = kill(ring, "");
    expect(ring.entries).toEqual(["keep me"]);
    expect(yankLatest(ring)).toBe("keep me");
  });

  it("evicts the oldest entry past capacity (bounded ring)", () => {
    let ring = createKillRing(2);
    ring = kill(ring, "a");
    ring = kill(ring, "b");
    ring = kill(ring, "c");
    expect(ring.entries).toEqual(["c", "b"]); // "a" evicted
    expect(ring.entries.length).toBe(2);
    expect(yankLatest(ring)).toBe("c");
  });

  it("floors a nonsensical capacity to 1", () => {
    let ring = createKillRing(0);
    expect(ring.max).toBe(1);
    ring = kill(ring, "x");
    ring = kill(ring, "y");
    expect(ring.entries).toEqual(["y"]);
  });

  it("is immutable — kill returns a new ring, the input is untouched", () => {
    const before = kill(createKillRing(), "one");
    const after = kill(before, "two");
    expect(before.entries).toEqual(["one"]);
    expect(after.entries).toEqual(["two", "one"]);
    expect(after).not.toBe(before);
  });

  it("carries a paste-collapse token as its exact substring (atomic yank)", () => {
    const token = "[pasted 300 lines — sent in full]";
    const ring = kill(createKillRing(), `lead ${token} tail`);
    // The whole cut — token included — round-trips verbatim; the W1-13 helpers re-match it on yank.
    expect(yankLatest(ring)).toBe(`lead ${token} tail`);
  });
});
