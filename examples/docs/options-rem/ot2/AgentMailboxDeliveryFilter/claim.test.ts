// A claim takes the lowest sequence; limit is applied before that choice, so limit 1 claims the
// newest delivery; the claim's time is the option now, and a now in the filter changes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./claim.ts";

test("how a claim reads its filter", async () => {
  assert.deepEqual(await main(), {
    noLimit: "job-1",
    limitOne: "job-3",
    nowInTheFilter: "nothing to claim",
    nowInTheOptions: "job-4"
  });
});
