import { describe, expect, it } from "vitest";
import { backgroundFailureLine } from "./background-failure-line.js";
import type { ChatBackgroundTask } from "./background-tasks.js";

const failed = (over: Partial<ChatBackgroundTask> = {}): ChatBackgroundTask => ({
  id: "bg-1",
  target: "coder",
  task: "fix it",
  status: "failed",
  startedAt: "2026-01-01T00:00:00.000Z",
  carriedTurns: 0,
  promise: Promise.resolve(),
  error: "fetch failed",
  ...over,
});

describe("backgroundFailureLine", () => {
  it("names the task, the reason in plain words and the next step", () => {
    expect(backgroundFailureLine(failed(), [])).toBe(
      "✗ background task bg-1 failed: couldn't reach the AI provider.\n  try again: /resume-task bg-1 · details: /task bg-1",
    );
    expect(backgroundFailureLine(failed({ error: "no attempt passed" }), [])).toContain(
      "bg-1 failed: no attempt passed\n",
    );
  });

  it("masks a key and control characters in the reason", () => {
    const key = `sk-${"a1B2".repeat(12)}`;
    const line = backgroundFailureLine(failed({ error: `bad \u001b[31mthing\n${key}` }), []);
    expect(line).toContain("bg-1 failed: bad thing");
    expect(line).not.toContain(key);
    expect(line).not.toContain("\u001b");
  });

  it("leaves a script's step, and an attempt that a best-of task runs, to what started them", () => {
    const bestOf = { groupId: "bg-0", tries: 2, verifyCommand: "true" } as const;
    const attempt = failed({ bestOf: { ...bestOf, role: "attempt" } });
    const group = failed({ id: "bg-0", bestOf: { ...bestOf, role: "group" } });
    expect(
      backgroundFailureLine(attempt, [{ ...group, status: "running" }, attempt]),
    ).toBeUndefined();
    // Started again by itself: nothing else reports it.
    expect(backgroundFailureLine(attempt, [group, attempt])).toContain(
      "try again: /resume-task bg-1",
    );
    const scriptLane = { runId: "run-1" } as unknown as NonNullable<
      ChatBackgroundTask["scriptLane"]
    >;
    expect(backgroundFailureLine(failed({ scriptLane }), [])).toBeUndefined();
  });
});
