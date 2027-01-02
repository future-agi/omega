/** A deleted chat takes along what `/goal` and `/side` had set in it. */
import { describe, expect, it } from "vitest";
import { goalAndSideNotes } from "./goal-and-side-notes.js";
import { createGoalLoop } from "./goal-loop.js";

describe("the goal and the side notes of a deleted chat", () => {
  it.each([
    [{ goal: "find the boat", sideNotes: [] }, "Your goal goes too.", "Your goal is gone too."],
    [
      { goal: undefined, sideNotes: ["it is blue"] },
      "Your side note goes too.",
      "Your side note is gone too.",
    ],
    [
      { goal: undefined, sideNotes: ["it is blue", "it is small"] },
      "Your side notes go too.",
      "Your side notes are gone too.",
    ],
    [
      { goal: "find the boat", sideNotes: ["it is blue", "it is small"] },
      "Your goal and your side notes go too.",
      "Your goal and your side notes are gone too.",
    ],
  ])("are named before and after: %o", (state, before, after) => {
    const both = goalAndSideNotes(state);
    expect(both.goToo()).toBe(before);
    expect(both.forget()?.line).toBe(after);
    expect(state).toEqual({ goal: undefined, sideNotes: [] });
    expect([both.goToo(), both.forget()]).toEqual([undefined, undefined]);
  });

  it.each(["runs", "is paused"])(
    "are also the goal of /goal run that %s: it does not go on",
    (how) => {
      const loop = createGoalLoop();
      loop.start({ objective: "find the boat", budget: {}, tokensAtStart: 0 });
      if (how === "is paused") loop.stop("interrupted");
      const both = goalAndSideNotes({ goal: undefined, sideNotes: [] }, loop);
      expect(both.goToo()).toBe("Your goal goes too.");
      expect(both.forget()?.cleared).toEqual(["goal"]);
      expect([loop.nextIterationPrompt(), loop.resume(0), loop.snapshot().objective]).toEqual([
        undefined,
        false,
        "",
      ]);
    },
  );
});

describe("goalAndSideNotes with explicitly paused /goal pause", () => {
  it("recognizes and clears a loop paused via pause()", () => {
    const loop = createGoalLoop({ resilience: "long-running" });
    loop.start({ objective: "audit checkpoints", budget: {}, tokensAtStart: 0 });
    loop.pause();
    const both = goalAndSideNotes({ goal: undefined, sideNotes: [] }, loop);
    expect(both.goToo()).toBe("Your goal goes too.");
    expect(both.forget()?.cleared).toEqual(["goal"]);
    expect(loop.activeSnapshot()).toBeUndefined();
  });
});
