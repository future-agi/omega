// onViolation sees each refused operation with its rule and what matched; inspectCommand reports
// nothing to it, because nothing ran.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./on-violation.ts";

test("the collector records the file-tool violations and not the inspection", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "read forbidden-path answers/q1.txt -> answers",
    "write read-only-write tests/grade.sh -> tests"
  ]);
});
