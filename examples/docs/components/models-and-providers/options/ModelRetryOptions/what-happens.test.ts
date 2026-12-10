// Pins the "What happens" table: the waits double from baseDelayMs, stop growing at maxDelayMs, and
// the run ends after maxRetries + 1 attempts, on a failure that is not transient, or on one that is
// not marked replay-safe.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./what-happens.ts";

test("the retry schedule for each policy", async () => {
  assert.deepEqual(await main(), [
    "{ isAdditionalReplaySafe: 429 }",
    "  attempt 1  429  retry in 500 ms",
    "  attempt 2  429  retry in 1000 ms",
    "  attempt 3  200  answered",
    "{}",
    "  attempt 1  429  thrown: not replay-safe",
    "{ isAdditionalReplaySafe: always }",
    "  attempt 1  401  thrown: not transient",
    "{ maxRetries: 5, isAdditionalReplaySafe: always }",
    "  attempt 1  503  retry in 500 ms",
    "  attempt 2  503  retry in 1000 ms",
    "  attempt 3  503  retry in 2000 ms",
    "  attempt 4  503  retry in 4000 ms",
    "  attempt 5  503  retry in 8000 ms",
    "  attempt 6  503  thrown: retries used up",
    "{ maxRetries: 4, baseDelayMs: 200, maxDelayMs: 1000, isAdditionalReplaySafe: always }",
    "  attempt 1  500  retry in 200 ms",
    "  attempt 2  500  retry in 400 ms",
    "  attempt 3  500  retry in 800 ms",
    "  attempt 4  500  retry in 1000 ms",
    "  attempt 5  200  answered"
  ]);
});
