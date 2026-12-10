// The smallest verification example, keyless: the verifier model is a recorded reply served in the
// vendor's wire format; the check it wrote really runs in the sandbox against invoice.json.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./smallest-output.ts";
import { CHECK, MODEL, responder } from "./smallest-replies.ts";
import { main } from "./smallest.ts";

export const EXPECTED = [
  "verdict:  fail",
  "evidence: REALITY_VERDICT: FAIL: total is 45 but the lines sum to 42.5",
  `check:    ${CHECK.trim().length} chars, starting #!/usr/bin/env bash`
];

test("the authored check runs against the real file and fails it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.verdict, "fail");
  assert.equal(result.authoredCheck, CHECK.trim(), "the gate keeps the check it ran");
  assert.equal(requests.length, 1, "one model call: the verifier writes the check");
  const prompt = lastUserText(requests[0]!.view);
  assert.match(prompt, /invoice\.json must have a total equal to the sum of its lines/);
  assert.match(prompt, /REALITY_VERDICT: PASS/, "the prompt states the verdict grammar");
  assert.match(prompt, /must NOT create,\noverwrite, modify/, "and the read-only rule");
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
