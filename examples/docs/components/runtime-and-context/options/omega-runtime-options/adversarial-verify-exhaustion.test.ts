// exhaustion: after one refuted repair, `fail_closed` throws and returns no answer; `deliver_refuted`, the
// default for a verifier that does not declare `kind: "executed"`, returns the last answer with a refuted receipt.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./adversarial-verify-exhaustion.ts";
import { RECORDED, main as noKey } from "./adversarial-verify-exhaustion-no-key.ts";

test("fail_closed throws; deliver_refuted returns the answer with a refuted receipt", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  const failClosed = result.failClosed as Error;
  assert.equal(failClosed.name, "AdversarialVerificationExhaustedError");
  assert.match(failClosed.message, /after 1 repair retry: The total leaves out the \$7 shipping\./);
  assert.equal(result.delivered.content, "The total is $35.");
  assert.equal(result.receipt.status, "refuted");
  // fail_closed: answer, repair; deliver_refuted: answer, repair, then two continuations (continueOnRefutation's default).
  assert.equal(requests.length, 6);
  assert.match(requests[1]!.view.messages.map((m) => m.text).join("\n"), /\[ADVERSARIAL-VERIFY\]/);
  for (const index of [4, 5]) {
    assert.match(requests[index]!.view.messages.map((m) => m.text).join("\n"), /still finds your solution WRONG or INCOMPLETE after your repair/);
  }
});

test("the no-key runner prints both outcomes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "fail_closed:     AdversarialVerificationExhaustedError",
    'deliver_refuted: "The total is $35.", receipt refuted',
    "claim:           An independent check could not confirm this: The total leaves out the $7 shipping."
  ]);
});
