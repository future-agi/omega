// A refused run (a core refusal stopped it before any step succeeded) is its own outcome: analytics count it in a
// `refused` bucket outside the errors and the error rate, and Studio treats it as a run that ended.
import { describe, expect, it } from "vitest";
import {
  aggregateStudioRunAnalytics, countStudioRunStatuses, publicRunMetadata, STUDIO_RUN_STATS_STATUSES, STUDIO_THREAD_STATUS_OF_RUN,
  type StudioRunListItem, type StudioRunTotals
} from "@omega/studio-protocol";
import type { AgentWorkflowRunOutput } from "@omega/core";
import { STUDIO_ENDED_STATUSES, STUDIO_RETAINED_STATUSES } from "../store/retention.js";
import { aggregateRunStats } from "./run-stats.js";

const start = Date.UTC(2026, 2, 10);
const instant = (offset: number) => new Date(start + offset).toISOString();
const window = { since: instant(0), until: instant(3_600_000), bucket: "hour", by: null } as const;

function row(id: string, status: StudioRunListItem["status"], wallMs = 1000) {
  const createdAt = instant(0);
  const run: StudioRunListItem = { id, status, createdAt, updatedAt: instant(wallMs), workflowId: "w", traceId: id,
    threadId: null, project: null, lastCheckpointId: null, entryId: null };
  const totals: StudioRunTotals = { runId: id, status, live: false, startedAt: createdAt, endedAt: instant(wallMs), wallMs, agentMs: wallMs,
    humanWaitMs: 0, idleMs: 0, waits: 0, modelCalls: 0, toolCalls: 0, models: [], byModel: [],
    tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] }, steps: [] };
  return { run, totals, feedback: [] };
}

describe("refused run status", () => {
  it("run analytics count refused runs in their own bucket, outside errors, finished and the error rate", () => {
    const rows = [row("ok", "succeeded"), row("bad", "failed"), row("refused-1", "refused"), row("refused-2", "refused")];
    const total = aggregateStudioRunAnalytics(rows, window).total;
    expect(total.statuses).toMatchObject({ succeeded: 1, failed: 1, refused: 2 });
    expect(total).toMatchObject({ runs: 4, finished: 2, errors: 1, errorRate: 0.5 });
    expect(total.latency.timed).toBe(4);

    const onlyRefused = aggregateStudioRunAnalytics([row("r", "refused")], window).total;
    expect(onlyRefused).toMatchObject({ runs: 1, finished: 0, errors: 0, errorRate: null, statuses: { refused: 1, failed: 0 } });
  });

  it("status counts carry a refused entry, zero when no run has it", () => {
    expect(STUDIO_RUN_STATS_STATUSES).toContain("refused");
    expect(countStudioRunStatuses([row("a", "succeeded").run])).toMatchObject({ refused: 0, succeeded: 1 });
    const stats = aggregateRunStats([row("r", "refused").run, row("f", "failed").run]);
    expect(stats.runs).toMatchObject({ refused: 1, failed: 1 });
    expect(stats.lifecycle).toEqual({ count: 2, sumSeconds: 2 });
  });

  it("a refused run is in the ended set retention deletes from, and outside the retained set", () => {
    expect(STUDIO_ENDED_STATUSES.has("refused")).toBe(true);
    expect(STUDIO_RETAINED_STATUSES.has("refused")).toBe(false);
  });

  it("a thread whose deciding run is refused shows idle, not error", () => {
    expect(STUDIO_THREAD_STATUS_OF_RUN.refused).toBe("idle");
    expect(STUDIO_THREAD_STATUS_OF_RUN.failed).toBe("error");
  });

  it("a refused view publishes the runner's refusal envelope and drops a caller's copy", () => {
    const refusal = { kind: "policy", code: "WORKFLOW_APPROVAL_REJECTED", cause: "The approval was rejected.", next: "Approve it and resume the run." } as const;
    const run = { status: "refused", refusal } as unknown as AgentWorkflowRunOutput;
    expect(publicRunMetadata({ refusal: { kind: "setup" }, a2aTask: { label: "x" } }, "refused", run))
      .toEqual({ refusal, a2aTask: { label: "x" } });
    expect(publicRunMetadata({ refusal: { kind: "setup" }, other: 1 }, "refused")).toEqual({ other: 1 });
  });
});
