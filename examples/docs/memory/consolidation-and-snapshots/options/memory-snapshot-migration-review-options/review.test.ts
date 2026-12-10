import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./review.ts";

test("a destructive change pends until its gate is reviewed; then the migration may apply", async () => {
  assert.deepEqual(await main(), {
    unreviewed: { status: "review_required", pending: ["destructive_changes_reviewed"] },
    reviewed: { status: "review_required", pending: [] },
    decision: "ready"
  });
});
