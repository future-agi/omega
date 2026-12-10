// OmegaStructuredOutputSpec: the schema is checked, the description reaches the contract, parse shapes the value.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { reply } from "../../replies.ts";
import { main } from "./spec-fields.ts";

test("parse turns the checked JSON into the value, and the description is a line of the contract", async () => {
  const { result, requests } = await withReplay({ exchanges: [reply('{"orderId":"A-1042","amountCents":4250}')] }, main);

  assert.deepEqual(result.json, { orderId: "A-1042", amountCents: 4250 });
  assert.deepEqual(result.value, { orderId: "A-1042", amountUsd: 42.5, needsReview: false });
  assert.match(
    requests[0]!.view.system,
    /\n\nStructured output contract:\nDescription: The refund to issue\. amountCents is in US cents\.\n\n/
  );
  assert.match(requests[0]!.view.system, /"amountCents":\{"type":"integer","minimum":1\}/);
});

test("the schema is checked before parse runs: a reply that breaks it never reaches parse", async () => {
  // The first reply breaks the schema, and so does the repair turn's.
  const broken = '{"orderId":"A-1042","amountCents":0}';
  await assert.rejects(
    withReplay({ exchanges: [reply(broken, "01"), reply(broken, "02")] }, main),
    { message: "Structured output failed validation: $.amountCents must be >= 1" }
  );
});
