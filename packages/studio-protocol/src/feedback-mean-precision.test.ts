import { expect, it } from "vitest";
import * as protocol from "./index.js";

const since = "2026-01-01T00:00:00Z", until = "2026-01-01T01:00:00Z";
function check(scores: number[], mean: number) {
  const rows = scores.map((score, i) => ({
    run: { id: String(i), status: "succeeded" as const, createdAt: since, updatedAt: since, workflowId: "w",
      traceId: String(i), threadId: null, project: null, lastCheckpointId: null, entryId: "a" },
    totals: null, feedback: [{ key: "quality", score }],
  }));
  const result = protocol.aggregateStudioRunAnalytics(rows, { since, until, bucket: "hour", by: "entry" });
  const bucket = result.buckets[0]!;
  for (const slice of [result.total, bucket.total, bucket.groups[0]!]) {
    expect(slice.feedback).toEqual([{ key: "quality", count: scores.length, mean }]);
  }
}

it("retains a small signed score between cancelling large scores regardless of order", () => {
  for (const small of [1, -1]) {
    for (const large of [1e16, -1e16]) {
      check([large, small, -large], small / 3);
      check([large, -large, small], small / 3);
      check([small, large, -large], small / 3);
    }
  }
});

it("keeps finite means when the intermediate sum exceeds the binary64 range", () => {
  for (const large of [Number.MAX_VALUE, -Number.MAX_VALUE]) {
    check([large, large], large);
    check([large, large, -large], large / 3);
    check([large, large, 1, -large, -large], 0.2);
  }
});

it("rounds means at subnormal halfway points to an even significand", () => {
  const unit = Number.MIN_VALUE;
  check([0, unit], 0);
  check([unit, 2 * unit], 2 * unit);
  check([-unit, -2 * unit], -2 * unit);
});
