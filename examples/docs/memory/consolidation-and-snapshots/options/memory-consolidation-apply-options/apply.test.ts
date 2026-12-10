import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./apply.ts";

test("no rehearsal blocks; drift blocks unless allowed; apply writes and keeps unrelated memory", async () => {
  assert.deepEqual(await main(), {
    noRehearsal: "blocked",
    uncheckedDryRun: "ready",
    drifted: "blocked",
    tolerant: "applied, records 3"
  });
});
