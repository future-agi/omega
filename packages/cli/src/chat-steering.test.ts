import { describe, expect, it } from "vitest";
import { foldSteeringInput, steerableInterruptNotice, type SteerContext } from "./chat-steering.js";

describe("chat-steering — foldSteeringInput", () => {
  const userLine = "actually, use a binary search instead";

  it("preserves the user's line verbatim at the end of the folded input", () => {
    const folded = foldSteeringInput(userLine, { interruptedTurn: 3, partialChars: 120 });
    expect(folded.endsWith(userLine)).toBe(true);
  });

  it("frames the steer as a deliberate course-correction (barge-in semantics)", () => {
    const folded = foldSteeringInput(userLine, { interruptedTurn: 3, partialChars: 120 });
    expect(folded).toContain("[steering]");
    expect(folded).toContain("course-correction");
    // Must instruct against blindly resuming the interrupted path.
    expect(folded.toLowerCase()).toContain("do not blindly resume");
  });

  it("acknowledges existing partial work when partialChars > 0", () => {
    const folded = foldSteeringInput(userLine, { interruptedTurn: 3, partialChars: 200 });
    expect(folded).toContain("mid-stream");
    expect(folded).toContain("conversation above");
  });

  it("uses the no-output framing when the barge-in preceded any output", () => {
    const folded = foldSteeringInput(userLine, { interruptedTurn: 1, partialChars: 0 });
    expect(folded).toContain("before your answer was finished");
    expect(folded).not.toContain("mid-stream");
  });

  it("is deterministic: identical inputs produce identical output", () => {
    const ctx: SteerContext = { interruptedTurn: 2, partialChars: 50 };
    expect(foldSteeringInput(userLine, ctx)).toEqual(foldSteeringInput(userLine, ctx));
  });

  it("does not mutate or drop the user content even when it contains markup", () => {
    const tricky = "redo step [steering] and keep the `code`";
    const folded = foldSteeringInput(tricky, { interruptedTurn: 0, partialChars: 0 });
    expect(folded.endsWith(tricky)).toBe(true);
  });
});

describe("chat-steering — steerableInterruptNotice", () => {
  it("tells the user their next message steers (not a fresh restart)", () => {
    const notice = steerableInterruptNotice();
    expect(notice).toContain("interrupted");
    expect(notice.toLowerCase()).toContain("steers from here");
    expect(notice.toLowerCase()).toContain("won't restart");
  });
});
