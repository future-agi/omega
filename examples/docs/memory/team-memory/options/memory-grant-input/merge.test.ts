// Rights accumulate across grants; an omitted inherited keeps the earlier setting and an explicit
// false narrows it; the latest grant's author and time are recorded; a blank principal and an empty
// rights list are refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./merge.ts";

test("MemoryGrantInput merges rights and inheritance", async () => {
  const result = await main();
  assert.deepEqual(result.grants, [
    "read inherited=true at 2026-09-01T09:00:00.000Z",
    "read+write inherited=true at 2026-09-02T09:00:00.000Z",
    "read+write inherited=false at 2026-09-03T09:00:00.000Z"
  ]);
  assert.deepEqual(result.reaches, [true, true, false]);
  assert.deepEqual(result.refused, ["MMS_INVALID_PRINCIPAL", "MMS_INVALID_GRANT"]);
});
