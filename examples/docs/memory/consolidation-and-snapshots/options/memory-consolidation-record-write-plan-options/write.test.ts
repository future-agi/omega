import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./write.ts";

test("recordId and recordCreatedAt fill the new record; the write goes through review", async () => {
  assert.deepEqual(await main(), {
    defaultId: "mem_durable_<fingerprint>",
    defaultCreatedAt: "2026-09-25T02:00:00.000Z",
    named: { id: "mem_refund_policy", createdAt: "2026-09-01T00:00:00.000Z" },
    actions: ["write_memory_record", "refresh_retrieval_index"],
    status: "review_required"
  });
});
