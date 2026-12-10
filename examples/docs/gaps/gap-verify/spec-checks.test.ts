// The spec-checks example, keyless: the extractor model is a recorded reply; the contract parser, the
// composed shell check, the per-attempt workspace copies and the sandbox runs are real.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { parseContract } from "@omega/core";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./spec-checks-output.ts";
import { CONTRACT, MODEL, responder } from "./spec-checks-replies.ts";
import { TASK, main } from "./spec-checks.ts";

export const EXPECTED = [
  "broken  accept false, likely_wrong, executed failed: the spec's stated acceptance check did not " +
    'pass: `node summarize.mjs` (expected {"kind":"equals_text","text":"total=42"})',
  "fixed   accept true, likely_correct, executed passed",
  "attempts: 2 opened, each in its own copy, all removed"
];

test("the stated check fails the broken module and passes the fixed one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(requests.length, 1, "the contract is extracted once per task and reused");
  assert.equal(lastUserText(requests[0]!.view), `TASK SPEC:\n${TASK}\n\nOutput ONLY the JSON contract.`);
  for (const copy of result.opened) assert.equal(existsSync(copy), false, "each attempt was removed");
});

test("the parser keeps only what the task text says", () => {
  const contract = parseContract(JSON.stringify(CONTRACT), TASK)!;
  assert.deepEqual(contract.deliverables, ["/app/summarize.mjs"], "notes.txt is not in the task");
  assert.equal(contract.statedCheck?.command, "node summarize.mjs");
  const invented = parseContract(JSON.stringify({ ...CONTRACT, statedCheck: {
    command: "node summarize.mjs --strict", expected: { kind: "exit_zero" } } }), TASK)!;
  assert.equal(invented.statedCheck, null, "a command the task never states is dropped");
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
