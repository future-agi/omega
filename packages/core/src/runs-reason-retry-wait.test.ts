import { describe, expect, it } from "vitest";
import { summarizeDurableRun, type DurableRunRecord } from "./runs.js";

/**
 * A run parked or cancelled while it waits for a scheduled retry keeps the retry state the controller wrote for the
 * next attempt (`attempt` counted up, `notBefore` set). That attempt has not run, so the summary's `attemptsUsed`
 * leaves it out, as it does for the same run while `queued`.
 */
function waiting(status: DurableRunRecord["status"]): DurableRunRecord {
  const at = "2026-11-28T12:00:00.000Z";
  return {
    id: "durable_run_wait", status, agent: { id: "support", name: "Support", instructions: "Answer.", model: "echo" },
    input: { input: "Where is A-1?" }, sessionId: "session_wait", traceId: "trace_wait", createdAt: at, updatedAt: at, startedAt: at,
    checkpoints: [],
    metadata: { durableRunRetry: { attempt: 2, maxAttempts: 3, backoffMs: 1000, backoffFactor: 2, maxBackoffMs: 60_000, notBefore: "2099-01-01T00:00:00.000Z" } }
  } as unknown as DurableRunRecord;
}

function retry(record: DurableRunRecord): Record<string, unknown> {
  return summarizeDurableRun(record).retry as Record<string, unknown>;
}

describe("attemptsUsed of a run that waits for a scheduled retry", () => {
  it.each(["queued", "paused", "cancelled", "waiting_for_input"] as const)("a %s run counts the one attempt that ran", (status) => {
    expect(retry(waiting(status)).attemptsUsed).toBe(1);
  });
});
