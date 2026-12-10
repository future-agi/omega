import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./proof.ts";

test("the proof receipt keeps derived evidence, adds yours, and takes your timestamp", async () => {
  assert.deepEqual(await main(), {
    rollback: "applied",
    proof: "passed",
    generatedAt: "2026-09-25T03:00:00.000Z",
    incident: ["INC-40218"],
    approval: ["approval:cto-2026-09-25"]
  });
});
