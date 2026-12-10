// Pins what the "Check that it works" command prints, line for line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { REPAIRED, main } from "./check.ts";

test("the check prints the contact the model repaired, after one repair call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await main();
  assert.deepEqual(result, { value: REPAIRED, attempts: 1 });
  assert.equal(requests.length, 1);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["Ada Lovelace <ada@example.com> tags=math repairs=1"]
  ]);
});
