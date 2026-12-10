// Pins the two lines the verification page's held-out grade output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./research-answer-grade-output.ts";

test("the research answer passes the completion check and the held-out grade", async () => {
  assert.deepEqual(await main(), [
    "answer:   2.4 (completion check: verified)",
    'held-out: proven true, normalized output "2.4" == gold "2.4"'
  ]);
});
