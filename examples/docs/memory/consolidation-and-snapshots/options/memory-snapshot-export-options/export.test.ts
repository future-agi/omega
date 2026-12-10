import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./export.ts";

test("a filtered bundle holds one workspace, and restoring it replaces the whole store", async () => {
  assert.deepEqual(await main(), {
    records: ["Acme pays net 30."],
    label: "acme-2026-09",
    operations: 0,
    afterRestore: ["Acme pays net 30."],
    restoreBy: "ops-oncall",
    restoreMetadata: { reason: "undo bad import" }
  });
});
