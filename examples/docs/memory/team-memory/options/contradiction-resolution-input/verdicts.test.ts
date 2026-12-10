// Each verdict writes one typed edge; validFrom defaults to the newer statement's recording time;
// now stamps the decision; chain links the second receipt to the first; an agent is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./verdicts.ts";

test("resolution verdicts and receipt fields", async () => {
  assert.deepEqual(await main(), {
    edges: [
      "newer_supersedes_older: updates newer",
      "older_stands_reject_newer: contradicts older",
      "both_valid_different_context: contradicts newer",
      "both_wrong_reject_both: contradicts newer",
      "escalate: contradicts newer"
    ],
    defaultValidFrom: true,
    firstDecidedAt: "2026-09-01T09:00:00.000Z",
    chained: true,
    secondId: true,
    agent: "memory_review_requires_human"
  });
});
