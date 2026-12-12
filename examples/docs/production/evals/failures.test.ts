// Pins the failure behaviour the evals page states, line by line.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./failures.ts";

test("what throws, and what only fails a judge", async () => {
  assert.deepEqual(await main(), [
    "no cases: throws: EvalSuite requires at least one case.",
    "unknown judge kind: throws: $.cases[0].judges[0].kind is not a supported eval judge.",
    'mis-cased sequence mode: throws: $.cases[0].judges[0].params.mode must be one of exact, prefix, subsequence; got "Exact".',
    "judge missing a parameter: throws: output.exact requires string param: text",
    "tool throws: a failed: Tool success rate was 0.000 (0/1).",
    'model call throws in case b: a passed: Output contained 1/1 expected text fragment(s). Matched expected text: "Done".; b failed: upstream returned 503'
  ]);
});
