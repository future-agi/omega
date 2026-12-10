import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./undo.ts";

test("rehearsal evidence is required; the applied result and release evidence only on request", async () => {
  assert.deepEqual(await main(), {
    noEvidence: "held",
    beforeApply: "ready",
    needsApplied: "held",
    needsRelease: "held",
    withRelease: "ready"
  });
});
