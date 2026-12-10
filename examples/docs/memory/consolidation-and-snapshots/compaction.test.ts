import assert from "node:assert/strict";
import { test } from "node:test";
import { compactLowValueMemories, createMemoryEventLog } from "@omega/memory";
import { main } from "./compaction.ts";

test("the two oldest stale memories are evicted, the cap keeps the third, the recent one stays", async () => {
  assert.deepEqual(await main(), {
    rehearsed: { evicted: ["Disk alert on host a1.", "Disk alert on host b2."], tombstones: 0 },
    evicted: ["Disk alert on host a1.", "Disk alert on host b2."],
    retained: ["Disk alert on host c3.", "Backups moved to 02:00."],
    reason: "compaction: decayed (> 2592000000ms) + never-validated + unused"
  });
});

test("an invalid policy is refused", () => {
  const log = createMemoryEventLog();
  assert.throws(() => compactLowValueMemories(log, { decayAgeMs: -1, maxEvictions: 1 }), { code: "MMG_INVALID_POLICY" });
  assert.throws(() => compactLowValueMemories(log, { decayAgeMs: 0, maxEvictions: 1.5 }), { code: "MMG_INVALID_POLICY" });
});
