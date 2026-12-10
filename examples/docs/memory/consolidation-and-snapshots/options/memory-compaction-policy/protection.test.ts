import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./protection.ts";

test("promoted memory is protected; cited sources are kept unless protection is off; scope limits the run", async () => {
  assert.deepEqual(await main(), {
    protected: ["Backups run at 02:00."],
    evicted: ["Old alert on host a1."],
    evictedWithoutProtection: ["Rotate keys monthly.", "Rotate keys monthly.", "Old alert on host a1."]
  });
});
