import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rollback.ts";

test("dry run is ready; apply needs approval; drift blocks unless allowed, which overwrites new memory", async () => {
  assert.deepEqual(await main(), {
    dryRun: "ready",
    noApproval: "blocked",
    drifted: "blocked",
    forced: "applied, records 3"
  });
});
