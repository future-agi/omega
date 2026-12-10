// The evidence policy is a declaration: the model still reads the whole, unredacted result, and a
// contract policy is what turns `required` into a check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./evidence.ts";

const MODEL = "openai:gpt-4o-mini";
const RECORDED = [
  replyExchange(MODEL, { id: "01", toolCalls: [{ id: "call_01", name: "lookup_customer", arguments: { customerId: "C-9" } }] }),
  replyExchange(MODEL, { id: "02", text: "Email ada@example.com." })
];

test("maxPreviewChars and redact do not change what the model reads", async () => {
  const { requests } = await withReplay({ exchanges: RECORDED }, () => main());
  const output = requests[1]!.view.toolResults[0]!.output;
  assert.ok(output.includes("ada@example.com"), "the email is not redacted");
  assert.ok(output.length > 20, "the result is not trimmed to maxPreviewChars");
});

test("a contract that requires evidence at high risk accepts required: true and refuses required: false", async () => {
  const policy = { requireEvidenceAtOrAbove: "high" as const };
  const { result } = await withReplay({ exchanges: RECORDED }, () => main({ required: true, contractPolicy: policy }));
  assert.equal(result.toolResults[0]!.ok, true);
  await assert.rejects(
    withReplay({ exchanges: [] }, () => main({ required: false, contractPolicy: policy })),
    /Tool 'lookup_customer' has high risk and must capture evidence at or above high\./
  );
});
