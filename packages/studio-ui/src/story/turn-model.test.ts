// Turns and versions (STUDIO-10X §6.4, §6.4.1): a fork or replay is a version of its parent's turn, never a turn of its
// own; versions are numbered in the order they were made with their lineage word; and the story never shows a history
// that did not happen: a version made after the next turn was asked ends the story with a branch note.
import { describe, expect, it } from "vitest";
import { findVersion, storyPlan, turnsOf, versionName, branchWord, type ConversationRun } from "./turn-model.js";

const run = (id: string, at: number, parent?: string, relation?: ConversationRun["relation"], more: Partial<ConversationRun> = {}): ConversationRun =>
  ({ id, createdMs: at, ...(parent === undefined ? {} : { parentRunId: parent, relation: relation ?? "replay" }), ...more });

describe("turnsOf", () => {
  it("makes one turn per run started from the agent, in the order they were made", () => {
    const turns = turnsOf([run("b", 20), run("a", 10)]);
    expect(turns.map((turn) => turn.versions.map((version) => version.runId))).toEqual([["a"], ["b"]]);
    expect(turns.map((turn) => turn.number)).toEqual([1, 2]);
  });

  it("puts a replay or fork under its parent's turn, numbered with its lineage word", () => {
    const turns = turnsOf([run("a", 10), run("b", 20), run("a2", 30, "a", "replay"), run("a3", 40, "a2", "fork")]);
    expect(turns).toHaveLength(2);
    const versions = turns[0]!.versions;
    expect(versions.map((version) => [version.runId, version.number, versionName(version)])).toEqual([
      ["a", 1, "Original"], ["a2", 2, "Replay"], ["a3", 3, "Fork"]
    ]);
  });

  it("names a fork by what it changed and a replay by where it started", () => {
    const turns = turnsOf([
      run("a", 10),
      run("a2", 20, "a", "fork", { editedNodeIds: ["input"], parentStep: 1 }),
      run("a3", 30, "a", "fork", { editedNodeIds: ["route"], parentStep: 2 }),
      run("a4", 40, "a", "fork", { editedNodeIds: ["fast_lane", "final"], parentStep: 3 }),
      run("a5", 50, "a", "fork", { editedNodeIds: [], parentStep: 3 }),
      run("a6", 60, "a", "replay", { parentStep: 3 }),
      run("a7", 70, "a", "replay", { parentStep: null })
    ]);
    expect(turns[0]!.versions.map((version) => versionName(version))).toEqual([
      "Original", "Fork: edited at Input", "Fork: edited at Route", "Fork: edited at Fast lane and Final", "Fork: step 3 run again",
      "Replay from step 3", "Replay from the start"
    ]);
  });

  it("says where a version stands among its turn's versions", () => {
    expect(branchWord(2, 3)).toBe("Branch 2 of 3");
  });

  it("names a version without an id or a v number", () => {
    const turns = turnsOf([run("a", 10), run("a2", 20, "a", "fork", { editedNodeIds: ["input"], parentStep: 1 })]);
    for (const version of turns[0]!.versions) expect(versionName(version)).not.toMatch(/\bv\d|as written|[Tt]urn \d|run \d/);
  });

  it("treats a copy, or a run whose parent is not in this conversation, as its own turn", () => {
    const turns = turnsOf([run("c1", 10, "elsewhere", "copy"), run("x", 20, "not-here", "replay")]);
    expect(turns.map((turn) => turn.versions[0]!.relation)).toEqual(["as-written", "as-written"]);
  });

  it("keeps a run not read yet (no time) last, in its given place", () => {
    const turns = turnsOf([run("new", Number.NaN), run("a", 10)]);
    expect(turns.map((turn) => turn.versions[0]!.runId)).toEqual(["a", "new"]);
    expect(findVersion(turns, "new")?.turn.number).toBe(2);
  });
});

describe("storyPlan", () => {
  const turns = turnsOf([run("a", 10), run("b", 20), run("a2", 30, "a")]);

  it("shows the version later turns continued, then those turns (a consistent history)", () => {
    const plan = storyPlan(turns, new Map());
    expect(plan.shown.map(({ version }) => version.runId)).toEqual(["a", "b"]);
    expect(plan.branch).toBeUndefined();
  });

  it("stops with a branch note when the version shown was made after the next turn was asked", () => {
    const plan = storyPlan(turns, new Map([[1, "a2"]]));
    expect(plan.shown.map(({ version }) => version.runId)).toEqual(["a2"]);
    expect(plan.branch).toMatchObject({ turnNumber: 2, firstRunId: "b", continued: { runId: "a", number: 1 } });
  });

  it("shows the newest version of the last turn", () => {
    const last = turnsOf([run("a", 10), run("a2", 20, "a"), run("a3", 30, "a")]);
    expect(storyPlan(last, new Map()).shown.map(({ version }) => version.runId)).toEqual(["a3"]);
  });
});
