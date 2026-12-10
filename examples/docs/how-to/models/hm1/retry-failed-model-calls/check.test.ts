// Pins what the "Check that it works" command prints, line for line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER, main } from "./check.ts";

test("the check prints both retries, the answer and the request count", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await main();
  assert.equal(result.content, ANSWER);
  assert.equal(requests.length, 3);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["retry 1 in 500 ms"],
    ["retry 2 in 1000 ms"],
    [ANSWER],
    ["requests sent: 3"]
  ]);
});
