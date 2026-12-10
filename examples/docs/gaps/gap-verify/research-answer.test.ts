// The research-answer how-to, keyless: a scripted model plays the researcher through routed wire
// replay; the tools, the evidence ledger, the repetition tracker, the completion check and the
// held-out gate are real.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertReferenceIsolated, heldOutGate, normalizedExactMatchScorer } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./research-answer-output.ts";
import { MODEL, responder } from "./research-answer-replies.ts";
import { main } from "./research-answer.ts";

export const EXPECTED = [
  'tool:     web_search {"query":"Aster X2 maximum payload"}',
  'tool:     web_search {"query":"Aster X2 maximum payload"}',
  "guard:    search_candidate_stagnation",
  'tool:     web_fetch {"url":"https://aster.example/x2"}',
  "check:    answer 2.4 rests on aster.example",
  'tool:     web_fetch {"url":"https://dronereview.example/aster-x2"}',
  "check:    answer 2.4 rests on aster.example, dronereview.example",
  "answer:   2.4 (completion check: verified)",
  'held-out: proven true, normalized output "2.4" == gold "2.4"'
];

test("a one-source answer is sent back; the two-source answer passes and is graded", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(requests.length, 6);
  assert.equal(result.ledger.distinctOrigins, 2);
  assert.equal(result.ledger.internetResearchCalls, 4);
});

test("the model is shown the guard's notice, then the source check's instruction", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  const texts = (index: number) => requests[index]!.view.messages.map((message) => message.text);
  assert.ok(texts(2).some((text) => text.includes("returned only candidate URLs already seen")));
  assert.ok(!texts(3).some((text) => text.includes("[source-diversity check]")));
  assert.ok(texts(4).some((text) => text.includes("[source-diversity check] Do NOT finalize yet.")));
});

test("two sources are not correctness: a wrong answer from two pages fails the held-out grade", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, responder("2.5"), () => main(MODEL));
  assert.equal((result.result.metadata?.adversarialVerification as { status: string }).status, "verified");
  assert.equal(result.graded.proven, false);
  assert.equal(result.graded.evidence, 'normalized output "2.5" != gold "2.4"');
});

test("the held-out gate fails closed, and a reference inside the agent's reach is refused", async () => {
  const missing = await heldOutGate<string>({
    outputOf: (answer) => answer,
    source: () => { throw new Error("grader offline"); },
    scorer: normalizedExactMatchScorer()
  })("2.4");
  assert.equal(missing.proven, false);
  assert.equal(missing.failure, "missing");
  const mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  writeFileSync(join(mirror, "gold.txt"), "2.4");
  assert.throws(() => assertReferenceIsolated(join(mirror, "gold.txt"), mirror), /NOT isolated/);
});

test("the isolation check compares path strings: it resolves neither .. nor symbolic links", () => {
  assert.doesNotThrow(() => assertReferenceIsolated("/answers/../work/gold.txt", "/work"));
  const mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  const gold = join(mkdtempSync(join(tmpdir(), "grader-")), "gold.txt");
  writeFileSync(gold, "2.4");
  symlinkSync(gold, join(mirror, "link.txt"));
  assert.doesNotThrow(() => assertReferenceIsolated(gold, mirror));
  assert.equal(readFileSync(join(mirror, "link.txt"), "utf8"), "2.4", "yet the mirror can read it");
});

test("the same run on another provider: only the model string changes", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODELS.anthropic, responder(), () => main(MODELS.anthropic));
  assert.deepEqual(result.log, EXPECTED);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
