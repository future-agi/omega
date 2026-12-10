// A guardrail with a check is enforced on the request; the spec keeps the declaration only, and the
// model never sees it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./guardrails.ts";

test("a card number in the request ends the run before any model call", async () => {
  const { result, requests } = await withReplay({ exchanges: [] }, () =>
    main("My card is 4111 1111 1111 1111. Refund order A-1042.")
  );

  assert.equal(requests.length, 0);
  assert.equal(result.result.content, 'The "no-card-numbers" guardrail blocked this request.');
  assert.deepEqual(result.result.guardrails, [
    {
      guardrailId: "no-card-numbers",
      stage: "input",
      severity: "block",
      action: "blocked",
      reason: "Found 1 personal data value (pii.credit-card)."
    }
  ]);
  assert.deepEqual(result.guardrails, [
    { id: "no-card-numbers", description: "Never send card numbers to the model.", severity: "block" }
  ]);
});

test("a clean request runs as usual, and the model never sees the guardrail", async () => {
  const { result, requests } = await withReplay({ exchanges: [answer("Order A-1042 is on its way.")] }, () =>
    main("Where is order A-1042?")
  );

  assert.equal(result.result.content, "Order A-1042 is on its way.");
  assert.equal(result.result.guardrails, undefined);
  assert.equal(requests[0]!.view.system, "Help with orders.");
  assert.ok(!JSON.stringify(requests[0]!.body).includes("card numbers"));
});
