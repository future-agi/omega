import { describe, expect, it } from "vitest";
import {
  advanceReveal,
  AdaptiveRevealPolicy,
  REVEAL_CATCH_UP_ENTER_AGE_MS,
  REVEAL_CATCH_UP_ENTER_LINES,
  REVEAL_CATCH_UP_EXIT_HOLD_MS,
  REVEAL_CATCH_UP_REENTER_COOLDOWN_MS,
  REVEAL_CATCH_UP_SEVERE_LINES,
  STREAM_REVEAL_CADENCE_MS,
} from "./stream-reveal.js";

describe("advanceReveal (reveal cadence)", () => {
  it("advances to the end of the next COMPLETE line once the tick budget elapses", () => {
    const next = advanceReveal({ fullText: "line1\nline2\nline3", committedLength: 0, now: 100, lastTickAt: 0, tickMs: 45 });
    expect(next).toBe("line1\n".length); // 6 — reveals one whole line, not the whole buffer
  });

  it("advances one line per call (paces multi-line bursts)", () => {
    const full = "a\nb\nc\n";
    const first = advanceReveal({ fullText: full, committedLength: 0, now: 100, lastTickAt: 0, tickMs: 45 });
    expect(first).toBe(2); // "a\n"
    const second = advanceReveal({ fullText: full, committedLength: first, now: 200, lastTickAt: 100, tickMs: 45 });
    expect(second).toBe(4); // "a\nb\n"
  });

  it("holds when the tick budget has NOT elapsed", () => {
    const next = advanceReveal({ fullText: "line1\nline2", committedLength: 3, now: 120, lastTickAt: 100, tickMs: 45 });
    expect(next).toBe(3); // now - lastTickAt = 20 < 45 → unchanged
  });

  it("clamps at the end when already caught up", () => {
    const full = "done";
    expect(advanceReveal({ fullText: full, committedLength: 4, now: 100, lastTickAt: 0, tickMs: 45 })).toBe(4);
    // An over-large committed length never exceeds the text length.
    expect(advanceReveal({ fullText: full, committedLength: 99, now: 100, lastTickAt: 0, tickMs: 45 })).toBe(4);
  });

  it("jumps straight to full length when the stream has ended, ignoring the cadence gate", () => {
    const full = "one\ntwo\nthree tail";
    const next = advanceReveal({ fullText: full, committedLength: 4, now: 100, lastTickAt: 99, tickMs: 45, streamEnded: true });
    expect(next).toBe(full.length); // full commit on end even though only 1ms elapsed
  });

  it("advances by one word when the tail has no newline yet", () => {
    const full = "no newline tail here";
    const next = advanceReveal({ fullText: full, committedLength: 0, now: 100, lastTickAt: 0, tickMs: 45 });
    expect(next).toBe("no ".length); // 3 — past the first word + its space
  });

  it("reveals the whole tail word when it is the last (no trailing space)", () => {
    const full = "word";
    const next = advanceReveal({ fullText: full, committedLength: 0, now: 100, lastTickAt: 0, tickMs: 45 });
    expect(next).toBe(4);
  });
});

describe("AdaptiveRevealPolicy (two-gear hysteresis)", () => {
  const linesOf = (n: number, prefix = "line"): string =>
    Array.from({ length: n }, (_, i) => `${prefix}-${i + 1}\n`).join("");

  it("stays in Smooth gear (1 line per 45ms tick) when backlog is below thresholds", () => {
    const policy = new AdaptiveRevealPolicy();
    const full = linesOf(5);
    const d1 = policy.step({
      fullText: full,
      committedLength: 0,
      now: 45,
      lastTickAt: 0,
      tickMs: STREAM_REVEAL_CADENCE_MS,
    });
    expect(d1.gear).toBe("smooth");
    expect(d1.drainedLines).toBe(1);
    expect(d1.nextCommittedLength).toBe("line-1\n".length);
  });

  it("enters CatchUp when queued complete lines >= 8 and drains the entire committed backlog in 1 tick", () => {
    const policy = new AdaptiveRevealPolicy();
    const full = `${linesOf(REVEAL_CATCH_UP_ENTER_LINES + 2)}partial tail`;
    const d = policy.step({
      fullText: full,
      committedLength: 0,
      now: 100,
      lastTickAt: 0,
      tickMs: STREAM_REVEAL_CADENCE_MS,
    });
    expect(d.gear).toBe("catch-up");
    expect(d.drainedLines).toBe(REVEAL_CATCH_UP_ENTER_LINES + 2);
    expect(full.slice(0, d.nextCommittedLength)).toBe(linesOf(REVEAL_CATCH_UP_ENTER_LINES + 2));
  });

  it("enters CatchUp when oldest unrevealed line age >= 120ms even with fewer than 8 lines", () => {
    const policy = new AdaptiveRevealPolicy();
    const full = linesOf(3);
    const d = policy.step({
      fullText: full,
      committedLength: 0,
      now: 200,
      lastTickAt: 100,
      tickMs: STREAM_REVEAL_CADENCE_MS,
      oldestQueuedAt: 200 - REVEAL_CATCH_UP_ENTER_AGE_MS,
    });
    expect(d.gear).toBe("catch-up");
    expect(d.drainedLines).toBe(3);
    expect(d.nextCommittedLength).toBe(full.length);
  });

  it("exits CatchUp only after calm (<= 2 lines && <= 40ms) is sustained for 250ms and enforces 250ms re-entry cooldown unless severe", () => {
    const policy = new AdaptiveRevealPolicy();
    let text = linesOf(10, "a");

    // t=100: enter catch-up & drain all 10 lines
    const enter = policy.step({
      fullText: text,
      committedLength: 0,
      now: 100,
      lastTickAt: 0,
      tickMs: STREAM_REVEAL_CADENCE_MS,
    });
    expect(enter.gear).toBe("catch-up");
    let committed = enter.nextCommittedLength;

    // t=150: calm starts (0 queued) -> still in catch-up until 250ms elapsed
    const calm1 = policy.step({
      fullText: text,
      committedLength: committed,
      now: 150,
      lastTickAt: 100,
      tickMs: STREAM_REVEAL_CADENCE_MS,
    });
    expect(calm1.gear).toBe("catch-up");

    // t=350 (200ms of calm < 250ms): still in catch-up
    const calm2 = policy.step({
      fullText: text,
      committedLength: committed,
      now: 350,
      lastTickAt: 150,
      tickMs: STREAM_REVEAL_CADENCE_MS,
    });
    expect(calm2.gear).toBe("catch-up");

    // t=400 (250ms of sustained calm): exits back to smooth!
    const exited = policy.step({
      fullText: text,
      committedLength: committed,
      now: 150 + REVEAL_CATCH_UP_EXIT_HOLD_MS,
      lastTickAt: 350,
      tickMs: STREAM_REVEAL_CADENCE_MS,
    });
    expect(exited.gear).toBe("smooth");

    // t=500 (100ms after exit < 250ms cooldown): moderate burst (10 lines) stays smooth!
    text += linesOf(10, "b");
    const cooled = policy.step({
      fullText: text,
      committedLength: committed,
      now: 500,
      lastTickAt: 400,
      tickMs: STREAM_REVEAL_CADENCE_MS,
    });
    expect(cooled.gear).toBe("smooth");
    expect(cooled.drainedLines).toBe(1);
    committed = cooled.nextCommittedLength;

    // t=560 (still inside 250ms cooldown): severe burst (>= 64 lines) bypasses cooldown!
    expect(560 - (150 + REVEAL_CATCH_UP_EXIT_HOLD_MS)).toBeLessThan(
      REVEAL_CATCH_UP_REENTER_COOLDOWN_MS,
    );
    text += linesOf(REVEAL_CATCH_UP_SEVERE_LINES, "c");
    const severe = policy.step({
      fullText: text,
      committedLength: committed,
      now: 560,
      lastTickAt: 500,
      tickMs: STREAM_REVEAL_CADENCE_MS,
    });
    expect(severe.gear).toBe("catch-up");
    expect(severe.nextCommittedLength).toBe(text.length);
  });
});
