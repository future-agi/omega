// The model skeptic, keyless: the desk and the skeptic are recorded replies; the runtime's repair
// loop, the reply parser, the judgement check and the receipts are real.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER,
  adversarialVerifyRefutationIsPlaceholder,
  adversarialVerifyResponseWithheldJudgement,
  buildAdversarialVerifyPrompt
} from "@omega/core";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./judgement-output.ts";
import { MODEL, RIGHT, WRONG, responder } from "./judgement-replies.ts";
import { main } from "./judgement.ts";

export const EXPECTED = [
  `answer:  ${RIGHT}`,
  "receipt: verified",
  'checked: 2 answer(s); evidence starts "[Host-recorded tool observations: total=1, shown=1, omitted=0]"',
  "calls:   lookup_order readOnly=true ok=true"
];

test("the skeptic's flaw sends the desk back once; the repaired answer is verified", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  const repair = requests.find((request) =>
    request.view.messages.some((message) => message.text.includes("refunded, not cancelled")))!;
  assert.ok(repair.view.messages.some((message) => message.text.includes("[ADVERSARIAL-VERIFY]")));
  const skeptic = requests.filter((request) => request.view.system.startsWith("Find the flaw"));
  assert.match(lastUserText(skeptic[0]!.view), /RECENT EVIDENCE:\n\[Host-recorded tool observations/);
});

test("a skeptic that hands back its prompt judged nothing: the answer is delivered unverified", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, responder({ echo: true }), () => main(MODEL));
  assert.equal(result.result.content, WRONG, "no repair ran: there was no flaw to repair");
  assert.deepEqual(result.lines.slice(1, 2), ["receipt: abstained (verifier_judgement)"]);
  assert.equal(result.seen.length, 1);
});

test("the judgement check keys on text only the prompt contains", () => {
  const prompt = buildAdversarialVerifyPrompt({ task: "t", claimedSolution: "c" });
  assert.equal(adversarialVerifyResponseWithheldJudgement(prompt), true);
  assert.equal(adversarialVerifyResponseWithheldJudgement("VERDICT: WRONG\nFLAW: off by one"), false);
  assert.equal(adversarialVerifyRefutationIsPlaceholder(ADVERSARIAL_VERIFY_FLAW_PLACEHOLDER), true);
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
