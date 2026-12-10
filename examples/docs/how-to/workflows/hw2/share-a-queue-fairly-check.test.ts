// Pins the lines the "Check that it works" output block of "Share a queue fairly" shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./share-a-queue-fairly-check.ts";

test("the check prints the lease order and the share of the first eight leases", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    " 1  acme/A-1",
    " 2  beta/B-1",
    " 3  gamma/G-1",
    " 4  acme/A-2",
    " 5  beta/B-2",
    " 6  gamma/G-2 failed, retry in 30 s",
    " 7  acme/A-3",
    " 8  acme/A-4",
    " 9  beta/B-3",
    "10  gamma/G-3",
    "11  acme/A-5",
    "12  acme/A-6",
    "13  gamma/G-2",
    "first 8 leases: acme 4, beta 2, gamma 2"
  ]);
});
