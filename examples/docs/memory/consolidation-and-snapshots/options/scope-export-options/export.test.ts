import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./export.ts";

test("redacted events are left out unless asked for, and never carry content; clocks stamp both ends", async () => {
  assert.deepEqual(await main(), {
    byDefault: 1,
    withRedacted: ["false Ada prefers email.", "true undefined"],
    exportedAt: "2026-09-25T00:00:00.000Z",
    importedAt: "2026-09-26T00:00:00.000Z",
    sourceTier: "unverified"
  });
});
