// Answer qualification: a run whose tool result declares a failed delegation gets a runtime notice in
// front of the model's answer and a metadata record; the transcript keeps the model's words; a
// receipt that claims verified but does not verify counts as unverified; the carry survives JSON.
import assert from "node:assert/strict";
import { test } from "node:test";
import { societyAnswerQualification } from "@omega/core";
import { withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./qualification-output.ts";
import { CLAIM, MODEL, responder } from "./qualification-replies.ts";
import { main } from "./qualification.ts";

export const EXPECTED = [
  "notice: _Note: the team's work for this answer could not be confirmed, so check the answer before you rely on it._",
  `model's answer: ${CLAIM}`,
  "after a compaction and a resume: 1 failed delegation",
  "a run without delegation results: no notice"
];

test("the runtime qualifies an answer its own tool results contradict", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(requests.length, 2);
  const content = String(result.run.content);
  assert.ok(content.endsWith(`\n\n${CLAIM}`), "the notice goes in front, the answer follows");
  const meta = result.run.metadata?.["societyAnswerQualification"] as { failedDelegations: number; notice: string };
  assert.equal(meta.failedDelegations, 1);
  assert.match(meta.notice, /a delegation in this run reported that it did not succeed/);
  const last = result.run.messages.filter((m) => m.role === "assistant").at(-1);
  assert.equal(last?.content, CLAIM, "the transcript keeps what the model said");
});

test("a receipt that presents as verified but does not verify counts against the answer", () => {
  const forged = { receiptId: "r1", successCriterion: "tests pass", status: "verified" };
  const qualified = societyAnswerQualification([{ id: "c1", name: "delegate", ok: true, content: forged }]);
  assert.equal(qualified?.unverifiedCriteria, 1);
  assert.equal(qualified?.verifiedCriteria, 0);
  assert.match(qualified?.notice ?? "", /0 of 1 delegated member criteria were machine-verified/);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
