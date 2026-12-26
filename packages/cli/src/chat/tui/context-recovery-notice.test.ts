import { describe, expect, it } from "vitest";
import {
  formatContextRecoveryNotices,
  ownStopInNotice,
  ownStopWords,
} from "./context-recovery-notice.js";
import type { TraceEvent } from "@omega/core";

function event(kind: TraceEvent["kind"], data: TraceEvent["data"]): TraceEvent {
  return {
    id: `${kind}-id`,
    traceId: "trace-1",
    runId: "run-1",
    kind,
    timestamp: "2026-12-20T00:00:00.000Z",
    data,
  };
}

describe("a stop by Omega itself, in plain words", () => {
  const reason =
    "Tool 'shell:{\"command\":\"test -f ready.txt\"}' repeated 4 times; fresh-start cap exhausted (3/3) — escalating to human/parent to avoid infinite loop.";
  const same = "the same step again and again, no progress";

  it("is found in the events before the last text of the turn, and in the row the engine writes", () => {
    const stopped = event("context.escalated", { turn: 17, reason });
    expect(ownStopWords([event("tool.started", {}), stopped])).toBe(same);
    expect(formatContextRecoveryNotices([stopped]).map(ownStopInNotice)).toEqual([same, undefined]);
    expect(ownStopWords([event("context.escalated", { reason: "No CoreMemory progress" })])).toBe(
      "no progress",
    );
    expect(ownStopWords([event("context.fresh_start", { attempt: 1 })])).toBeUndefined();
  });

  it("is none when the work went on after it, or when a helper gave up", () => {
    const stopped = event("context.escalated", { turn: 17, reason });
    expect(ownStopWords([stopped, event("tool.started", {})])).toBeUndefined();
    expect(ownStopWords([stopped], "trace-1")).toBe(same);
    expect(ownStopWords([stopped], "trace-of-the-answer")).toBeUndefined();
  });
});

describe("formatContextRecoveryNotices", () => {
  it("makes every automatic fresh start visible", () => {
    expect(
      formatContextRecoveryNotices([
        event("context.fresh_start", { turn: 4, attempt: 1 }),
        event("context.fresh_start", { turn: 9, attempt: 2 }),
      ]),
    ).toEqual([
      "Context recovery: Omega started a fresh attempt (1) from a compressed brief. Files and task state were kept; the stuck conversation was reset.",
      "Context recovery: Omega started a fresh attempt (2) from a compressed brief. Files and task state were kept; the stuck conversation was reset.",
    ]);
  });

  it("explains escalation and offers an actionable continuation", () => {
    expect(
      formatContextRecoveryNotices([
        event("context.escalated", { turn: 20, reason: "fresh-start cap exhausted" }),
      ]),
    ).toEqual([
      "Context recovery stopped this run: fresh-start cap exhausted",
      "Next: review the last answer, then use /checkpoint-fresh to continue from a compact task brief, or /new to start over.",
    ]);
  });
});
