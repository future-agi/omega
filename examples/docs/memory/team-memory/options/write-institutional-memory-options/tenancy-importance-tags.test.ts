// A workspace candidate without a workspaceId is refused; with one, the record carries it, the
// given importance, and the proposed tags plus institutional plus the extra tags, without duplicates.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tenancy-importance-tags.ts";

test("tenancy, importance and extraTags", async () => {
  assert.deepEqual(await main(), {
    refused: "memory_promotion_tenant_missing",
    workspaceId: "platform",
    importance: 0.8,
    tags: ["deploys", "institutional", "policy"]
  });
});
