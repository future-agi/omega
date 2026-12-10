import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rehearsal.ts";

test("eval evidence, rehearsal evidence and full action coverage are each required unless switched off", async () => {
  assert.deepEqual(await main(), {
    nothing: "held",
    full: "ready",
    oneActionMissing: "held",
    coverageOff: "ready",
    allOff: "ready"
  });
});
