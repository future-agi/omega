// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./leases-output.ts";

test("two disjoint lanes are leased and the overlapping lane is refused", (t) => {
  const log = t.mock.method(console, "log", () => {});
  main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "lease discount: src/price.js, test/price.js (owner agent:coder-1, status active)",
    "lease currency: src/format.js, test/format.js (owner agent:coder-2, status active)",
    "refused hotfix: overlaps lease-discount (src/price.js <> src), lease-currency (src/format.js <> src)"
  ]);
});
