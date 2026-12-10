// The candidate carries sourceRecordIds, scope, kind, tags and evidence; a repeated proposal adds only
// its sourceRecordIds and an occurrence; the approved record takes the proposed scope, kind and tags,
// and the scope decides which tenant id it needs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./source-and-kind.ts";

test("a proposal's fields reach the candidate and the written record", async () => {
  const result = await main();
  assert.deepEqual(result.merged, {
    sameCandidate: true,
    occurrences: 2,
    sourceRecordIds: ["mem_17", "mem_22", "mem_31"],
    proposedKind: "procedural"
  });
  assert.deepEqual(result.candidate, {
    proposedScope: "workspace",
    proposedTags: ["runbook"],
    evidence: { incidents: 3 }
  });
  assert.equal(result.wrongTenant, "memory_promotion_tenant_missing");
  assert.deepEqual(result.record, {
    scope: "workspace",
    workspaceId: "ops",
    kind: "procedural",
    tags: ["runbook", "institutional"],
    sourceRecordIds: ["mem_17", "mem_22", "mem_31"]
  });
  assert.deepEqual(result.defaults, { proposedScope: "org", proposedKind: null, proposedTags: [], sourceRecordIds: [] });
});
