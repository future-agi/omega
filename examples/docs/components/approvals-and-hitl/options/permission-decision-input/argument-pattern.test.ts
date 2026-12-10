// A "pattern" grant covers a family of calls: a glob on a string argument and a closed range on a
// number. Both keep every other argument equal to the request's, and refuse what they do not name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { covers, main, ROWS } from "./argument-pattern.ts";

test("the table the page shows", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "version: { glob: \"2.*\" }",
    "  {\"version\":\"2.4.1\",\"environment\":\"staging\"}     covered",
    "  {\"version\":\"3.0.0\",\"environment\":\"staging\"}     asks",
    "  {\"version\":\"2.4.1\",\"environment\":\"prod\"}        asks",
    "amount: { min: 0, max: 150 }",
    "  {\"amount\":150,\"orderId\":\"A1\"}                   covered",
    "  {\"amount\":150.01,\"orderId\":\"A1\"}                asks",
    "  {\"amount\":150,\"orderId\":\"B2\"}                   asks"
  ]);
});

test("a pattern that does not cover the request itself is refused before anything is recorded", async () => {
  const [version] = ROWS;
  await assert.rejects(
    covers(version!, { argumentScope: "pattern", matchPatterns: { version: { glob: "3.*" } } }),
    /nothing was decided/
  );
});

test("a pattern grant covers neither an added argument nor a dropped one", async () => {
  const [version] = ROWS;
  const extra = { ...version!, later: [{ version: "2.4.1", environment: "staging", force: true }, { version: "2.4.1" }] };
  assert.deepEqual(await covers(extra), ["asks", "asks"]);
});

test("a range does not cover a numeric string or a non-finite number", async () => {
  const [, amount] = ROWS;
  const odd = { ...amount!, later: [{ amount: "120", orderId: "A1" }, { amount: Number.NaN, orderId: "A1" }] };
  assert.deepEqual(await covers(odd), ["asks", "asks"]);
});
