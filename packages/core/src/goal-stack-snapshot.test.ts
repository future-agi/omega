import { describe, expect, it } from "vitest";
import { GoalStack } from "./goal-stack.js";
import { GoalStackSnapshotError, OMEGA_GOAL_STACK_SNAPSHOT_PROTOCOL } from "./goal-stack-snapshot.js";

function sample(): GoalStack {
  const stack = new GoalStack({ maxOpenFrames: 3, maxClosedHistory: 2 });
  stack.push({ goal: "read input", turn: 1 });
  stack.push({ goal: "write report", turn: 2 });
  stack.noteProgress({ id: "g2", turn: 3, note: "drafting" });
  stack.pop({ id: "g1", turn: 4 });
  stack.push({ goal: "verify", turn: 5 });
  stack.pop({ id: "g3", status: "abandoned", turn: 6, note: "not needed" });
  return stack;
}

describe("GoalStack snapshot/restore", () => {
  it("round-trips ids, statuses, notes, render and next-id allocation through JSON", () => {
    const original = sample();
    const snapshot = JSON.parse(JSON.stringify(original.snapshotState())) as unknown;
    const restored = GoalStack.restore(snapshot, { maxOpenFrames: 3, maxClosedHistory: 2 });
    expect(restored.snapshotState()).toEqual(original.snapshotState());
    expect(restored.render({ turn: 7 })).toBe(original.render({ turn: 7 }));
    expect(restored.closedFrames().map((f) => [f.id, f.status, f.note])).toEqual([["g1", "done", undefined], ["g3", "abandoned", "not needed"]]);
    // Identities continue: neither stack reuses g1..g3.
    expect(restored.push({ goal: "next", turn: 8 }).id).toBe("g4");
    expect(original.push({ goal: "next", turn: 8 }).id).toBe("g4");
    expect(restored.snapshotState()).toEqual(original.snapshotState());
  });

  it("restores an empty stack and keeps the snapshot detached from later mutation", () => {
    const stack = new GoalStack();
    const empty = stack.snapshotState();
    stack.push({ goal: "x", turn: 1 });
    expect(empty).toEqual({ protocol: OMEGA_GOAL_STACK_SNAPSHOT_PROTOCOL, counter: 0, open: [], closed: [] });
    expect(GoalStack.restore(empty).depth()).toBe(0);
  });

  const valid = () => JSON.parse(JSON.stringify(sample().snapshotState())) as Record<string, any>;
  it.each([
    ["unknown protocol", (s: Record<string, any>) => { s.protocol = "omega-goal-stack-snapshot/v9"; }],
    ["unknown field", (s: Record<string, any>) => { s.extra = 1; }],
    ["id beyond counter", (s: Record<string, any>) => { s.counter = 1; }],
    ["duplicate id", (s: Record<string, any>) => { s.closed[0].id = "g2"; }],
    ["malformed id", (s: Record<string, any>) => { s.open[0].id = "../g2"; }],
    ["closed status on an open frame", (s: Record<string, any>) => { s.open[0].status = "done"; }],
    ["open status on a closed frame", (s: Record<string, any>) => { s.closed[0].status = "open"; }],
    ["progress before opening", (s: Record<string, any>) => { s.open[0].lastProgressTurn = 0; }],
    ["negative turn", (s: Record<string, any>) => { s.open[0].openedTurn = -1; }],
    ["oversized goal", (s: Record<string, any>) => { s.open[0].goal = "x".repeat(501); }],
    ["blank note", (s: Record<string, any>) => { s.open[0].note = "  "; }],
    ["open frames out of push order", (s: Record<string, any>) => { s.counter = 5; s.open.unshift({ ...s.open[0], id: "g4" }); }],
    ["closed history beyond the cap", (s: Record<string, any>) => { s.counter = 9; s.closed.push({ ...s.closed[0], id: "g9" }); }],
    ["not an object", () => "nope"]
  ])("refuses %s instead of repairing it", (_label, mutate) => {
    const snapshot = valid();
    const replaced = mutate(snapshot);
    expect(() => GoalStack.restore(replaced ?? snapshot, { maxOpenFrames: 3, maxClosedHistory: 2 })).toThrow(GoalStackSnapshotError);
  });

  it("refuses a snapshot with more open frames than the restoring stack allows", () => {
    expect(() => GoalStack.restore(valid(), { maxOpenFrames: 1, maxClosedHistory: 2 })).not.toThrow();
    const wide = new GoalStack({ maxOpenFrames: 5 });
    for (let i = 0; i < 3; i += 1) wide.push({ goal: `g${i}`, turn: i });
    expect(() => GoalStack.restore(wide.snapshotState(), { maxOpenFrames: 2 })).toThrow(/exceed the cap/);
  });
});
