import { describe, expect, it } from "vitest";
import { GoalStack } from "./goal-stack.js";
import { GoalStackSnapshotError, OMEGA_GOAL_STACK_SNAPSHOT_PROTOCOL, validateGoalStackSnapshot } from "./goal-stack-snapshot.js";

describe("GoalStack snapshot sessionId scoping", () => {
  it("stamps sessionId when requested and round-trips through JSON and restore", () => {
    const stack = new GoalStack();
    stack.push({ goal: "gather booking details", turn: 1 });
    stack.push({ goal: "apply reservation update", turn: 1 });
    stack.pop({ id: "g1", turn: 2, status: "done" });

    const stamped = stack.snapshotState({ sessionId: "sess-alpha" });
    expect(stamped.protocol).toBe(OMEGA_GOAL_STACK_SNAPSHOT_PROTOCOL);
    expect(stamped.sessionId).toBe("sess-alpha");

    const parsed = JSON.parse(JSON.stringify(stamped)) as unknown;
    const validated = validateGoalStackSnapshot(parsed, { maxOpenFrames: 8, maxClosedHistory: 32, maxGoalChars: 500 });
    expect(validated.sessionId).toBe("sess-alpha");

    const restored = GoalStack.restore(parsed);
    expect(restored.openFrames().map((f) => f.id)).toEqual(["g2"]);
    expect(restored.push({ goal: "confirm change", turn: 3 }).id).toBe("g3");
  });

  it("omits sessionId when snapshotState is called with no options (guard)", () => {
    const stack = new GoalStack();
    stack.push({ goal: "check state", turn: 1 });
    const plain = stack.snapshotState();
    expect(Object.hasOwn(plain, "sessionId")).toBe(false);
  });

  it.each([
    ["empty string", ""],
    ["whitespace only", "   "],
    ["non-string value", 42],
    ["oversized sessionId", "s".repeat(257)]
  ])("rejects invalid sessionId (%s) during snapshot validation", (_label, badSessionId) => {
    const stack = new GoalStack();
    const raw = { ...stack.snapshotState(), sessionId: badSessionId };
    expect(() => GoalStack.restore(raw)).toThrow(GoalStackSnapshotError);
  });

  it("rejects blank or oversized sessionId passed to snapshotState", () => {
    const stack = new GoalStack();
    expect(() => stack.snapshotState({ sessionId: "   " })).toThrow(GoalStackSnapshotError);
    expect(() => stack.snapshotState({ sessionId: "x".repeat(257) })).toThrow(GoalStackSnapshotError);
  });
});
