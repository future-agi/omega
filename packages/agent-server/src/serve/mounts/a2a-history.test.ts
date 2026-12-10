import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol";
import { taskHistory } from "./a2a-history.js";

const run = (overrides: Partial<StudioRunView> = {}): StudioRunView => ({
  id: "run-1", workflowId: "workflow-1", traceId: "trace-1",
  threadId: "thread-1", entryId: "entry-1", status: "succeeded",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:01.000Z",
  startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:01.000Z",
  output: "answer", supersteps: 1, steps: [], checkpoints: [], ...overrides
});

function message(v1: boolean, part: { text: string } | { data: unknown }, contextId = "thread-1") {
  return {
    ...(v1 ? {} : { kind: "message" }),
    role: v1 ? "ROLE_AGENT" : "agent",
    parts: [v1 ? part : { kind: "text" in part ? "text" : "data", ...part }],
    messageId: "run-1:agent", taskId: "run-1", contextId
  };
}

const outputCases = [
  { name: "text", output: "answer", part: { text: "answer" } },
  { name: "empty text", output: "", part: { text: "" } },
  { name: "data", output: { answer: 42 }, part: { data: { output: { answer: 42 } } } },
  { name: "empty data", output: {}, part: { data: { output: {} } } },
  { name: "data with a text key", output: { text: "answer" }, part: { data: { output: { text: "answer" } } } },
  { name: "array", output: [1, "two"], part: { data: { output: [1, "two"] } } },
  { name: "number", output: 0, part: { data: { output: 0 } } },
  { name: "boolean", output: false, part: { data: { output: false } } },
  { name: "null", output: null, part: { data: { output: null } } },
  { name: "undefined output", output: undefined, part: { data: { output: null } } }
];

const nonSuccessStatuses = ["failed", "running", "queued", "waiting", "paused", "interrupted", "cancelled"] as const;

describe.each([true, false])("taskHistory v1=%s", (v1) => {
  it.each(outputCases)("matches task() for $name output", ({ output, part }) => {
    for (const limit of [1, 2, 10]) {
      expect(taskHistory(run({ output }), limit, v1)).toEqual([message(v1, part)]);
    }
  });

  it.each([0, 1, 2, 10])("returns only the last %s available messages", (limit) => {
    const expected = [message(v1, { text: "answer" })];
    expect(taskHistory(run(), limit, v1)).toEqual(limit === 0 ? [] : expected.slice(-limit));
  });

  it.each(nonSuccessStatuses)("returns no history for %s even with partial output", (status) => {
    const value = run({ status, output: "partial answer", endedAt: null });
    for (const limit of [0, 1, 2, 10]) expect(taskHistory(value, limit, v1)).toEqual([]);
  });

  it("does not invent a user message from a run view", () => {
    const value = run();
    expect(value).not.toHaveProperty("input");
    expect(taskHistory(value, 10, v1)).toEqual([message(v1, { text: "answer" })]);
  });

  it("uses the run id as context for a stateless run", () => {
    expect(taskHistory(run({ threadId: null }), 2, v1)).toEqual([
      message(v1, { text: "answer" }, "run-1")
    ]);
  });

  it("keeps message ids stable across limits and calls without mutating the view", () => {
    const output = Object.freeze({ answer: 42 });
    const value = Object.freeze(run({ output }));
    const expected = [message(v1, { data: { output } })];
    for (const limit of [1, 2, 10]) expect(taskHistory(value, limit, v1)).toEqual(expected);
    expect(value.output).toBe(output);
  });

  it("derives the message id and task id from the actual run id", () => {
    expect(taskHistory(run({ id: "run-2" }), 1, v1)).toEqual([
      { ...message(v1, { text: "answer" }), messageId: "run-2:agent", taskId: "run-2" }
    ]);
  });

  it("does not inspect internal steps or checkpoints", () => {
    const value = run();
    for (const field of ["steps", "checkpoints"]) {
      Object.defineProperty(value, field, { get() { throw new Error("internal state is not history"); } });
    }
    expect(taskHistory(value, 10, v1)).toEqual([message(v1, { text: "answer" })]);
  });

  it("omits unreadable output without throwing", () => {
    const value = run();
    Object.defineProperty(value, "output", { get() { throw new Error("unreadable output"); } });
    expect(taskHistory(value, 2, v1)).toEqual([]);
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "returns no history for invalid limit %s", (limit) => {
      expect(taskHistory(run(), limit, v1)).toEqual([]);
    }
  );
});
