// The input check blocks a credential with no model call; the output check masks the email address
// in the answer, in the result and in the transcript.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./guardrail-checks.ts";
import { FAKE_KEY, REFUND, main } from "./guardrail-checks-no-key.ts";

test("a credential is blocked before the model; an email address in the answer is masked", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { blocked, redacted } = await main();

  assert.equal(blocked.requests.length, 0, "no model call for a blocked request");
  assert.equal(blocked.result.content, 'The "no-credentials" guardrail blocked this request.');
  assert.deepEqual(blocked.result.guardrails, [
    {
      guardrailId: "no-credentials",
      stage: "input",
      severity: "block",
      action: "blocked",
      reason: "Found 1 secret value (secret.openai-key)."
    }
  ]);
  assert.ok(!JSON.stringify(blocked.result).includes(FAKE_KEY));

  assert.equal(redacted.requests.length, 1);
  assert.equal(redacted.result.content, "Write to [REDACTED:pii.email] and we refund within 5 days.");
  assert.deepEqual(redacted.result.guardrails?.map((outcome) => [outcome.guardrailId, outcome.stage, outcome.action]), [
    ["mask-emails", "output", "redacted"]
  ]);
  assert.ok(!JSON.stringify(redacted.result.messages).includes("billing@example.com"));

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'no-credentials blocked: The "no-credentials" guardrail blocked this request.',
    "mask-emails redacted: Write to [REDACTED:pii.email] and we refund within 5 days."
  ]);
});

test("an answer with nothing to mask passes both checks untouched", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "01", text: "Open Billing, then Refunds." })] },
    () => example(REFUND)
  );

  assert.equal(requests.length, 1);
  assert.equal(result.content, "Open Billing, then Refunds.");
  assert.equal(result.guardrails, undefined);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["passed: Open Billing, then Refunds."]);
});
