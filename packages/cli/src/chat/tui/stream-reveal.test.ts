import { describe, expect, it } from "vitest";
import { advanceReveal } from "./stream-reveal.js";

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
