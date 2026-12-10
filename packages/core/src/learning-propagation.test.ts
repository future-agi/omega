import { describe, it, expect } from "vitest";
import { createLearningBoard } from "./learning-propagation.js";

describe("learning-propagation — mid-run society blackboard", () => {
  it("a learning posted by one team is IMMEDIATELY visible to another (same run)", () => {
    const board = createLearningBoard();
    board.post({ text: "the G peak needs a baseline subtraction first", topic: "raman-fitting", sourceTeam: "teamA", kind: "pitfall" });
    // teamB, working concurrently, reads it right away (no turn boundary):
    const hits = board.relevant({ topic: "raman", excludeSource: "teamB" });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.text).toContain("baseline subtraction");
    expect(hits[0]?.sourceTeam).toBe("teamA");
  });

  it("excludeSource hides a team's own posts from itself", () => {
    const board = createLearningBoard();
    board.post({ text: "x", topic: "t", sourceTeam: "teamA" });
    expect(board.relevant({ topic: "t", excludeSource: "teamA" })).toHaveLength(0);
    expect(board.relevant({ topic: "t", excludeSource: "teamB" })).toHaveLength(1);
  });

  it("returns most-recent first, honoring limit", () => {
    const board = createLearningBoard();
    board.post({ text: "first", topic: "t" });
    board.post({ text: "second", topic: "t" });
    board.post({ text: "third", topic: "t" });
    const hits = board.relevant({ topic: "t", limit: 2 });
    expect(hits.map((h) => h.text)).toEqual(["third", "second"]);
  });

  it("topic match is a case-insensitive substring", () => {
    const board = createLearningBoard();
    board.post({ text: "y", topic: "Raman-Fitting-G-peak" });
    expect(board.relevant({ topic: "raman" })).toHaveLength(1);
    expect(board.relevant({ topic: "filter" })).toHaveLength(0);
  });

  it("expertsFor surfaces who-knows-what (transactive memory), most-prolific first", () => {
    const board = createLearningBoard();
    board.post({ text: "a", topic: "raman", sourceTeam: "teamA" });
    board.post({ text: "b", topic: "raman", sourceTeam: "teamA" });
    board.post({ text: "c", topic: "raman", sourceTeam: "teamB" });
    expect(board.expertsFor("raman")).toEqual(["teamA", "teamB"]);
  });

  it("render produces an injectable awareness block", () => {
    const board = createLearningBoard();
    board.post({ text: "avoid double-encoding", topic: "filter-js", sourceTeam: "teamA", kind: "pitfall" });
    const block = board.render({ topic: "filter" });
    expect(block).toContain("Learnings shared by the society");
    expect(block).toContain("[pitfall] avoid double-encoding (teamA)");
    expect(board.render({ topic: "nothing-here" })).toBe("");
  });
});
