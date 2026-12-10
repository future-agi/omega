import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./per-scope-limits.ts";

test("maxEvents trims each scope on its own; maxEventsPerKind trims the scope kind as a whole", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { perScope, perKind } = await main();

  assert.deepEqual(perScope.tombstoned, ["bob-1", "bob-2"]);
  assert.deepEqual(perScope.skipped, ["ada-1", "ada-2", "bob-3", "bob-4"]);
  assert.deepEqual(perKind.tombstoned, ["ada-1", "ada-2", "bob-1"]);
  assert.deepEqual(perKind.skipped, ["bob-2", "bob-3", "bob-4"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "maxEvents 2: tombstoned [bob-1, bob-2]",
    "maxEventsPerKind 3: tombstoned [ada-1, ada-2, bob-1]"
  ]);
});
