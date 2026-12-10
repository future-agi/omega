import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./on-event.ts";

test("onEvent sees received, then duplicate, denied, error or replied; its throws are swallowed", async () => {
  const { log, statuses } = await main();
  assert.deepEqual(statuses, ["ok", "duplicate", "denied", "ok"]);
  assert.deepEqual(log, [
    "received", "replied 2",
    "received", "duplicate",
    "received", "denied",
    "received", "error", `replied ${"⚠️ Something went wrong handling that — please try again.".length}`
  ]);
});
