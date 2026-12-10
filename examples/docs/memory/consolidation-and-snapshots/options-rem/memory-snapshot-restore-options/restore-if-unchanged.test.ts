import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./restore-if-unchanged.ts";

test("a restore given expectedStateFingerprint refuses once another write changed the store, then restores over the state read again", async () => {
  assert.deepEqual(await main(), {
    refused: "MEMORY_SNAPSHOT_RESTORE_CONFLICT",
    afterRefusal: 3,
    contents: ["Acme pays net 30."]
  });
});
