// The output script prints who ran what, the status and the merged artifact.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-output.ts";

test("the society output lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "research: ana done (attempts 1)",
    "review: cy done (attempts 1)",
    "status: completed",
    "1) One writer at a time [sqlite.org/lockingv3.html]\n2) WAL readers keep reading [sqlite.org/wal.html]\n---\nBoth facts are supported by the cited pages."
  ]);
});
