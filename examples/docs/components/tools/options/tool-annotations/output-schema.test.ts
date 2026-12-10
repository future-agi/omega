// outputSchema: with a rot detector, a result that breaks the declared shape stops the run before the
// model plans on it. Without a detector the same result goes to the model unchecked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { getInvoice, main } from "./output-schema.ts";

const MODEL = "openai:gpt-4o-mini";
const CALL = replyExchange(MODEL, {
  id: "01",
  toolCalls: [{ id: "call_01", name: "get_invoice", arguments: { invoiceId: "INV-7" } }]
});

test("a result that breaks outputSchema is flagged, and the run stops before another model call", async () => {
  const { result, requests } = await withReplay({ exchanges: [CALL] }, main);
  assert.equal(requests.length, 1);
  assert.equal(result.toolResults[0]!.ok, true, "the tool itself succeeded");
  assert.equal(result.contextRot?.[0]?.kind, "shape_mismatch");
  assert.equal(result.contextRot?.[0]?.disposition, "halt_needs_review");
  assert.match(result.contextRot?.[0]?.detail ?? "", /violates its declared output schema/);
});

test("without a rot detector, outputSchema changes nothing", async () => {
  const { result } = await withReplay(
    { exchanges: [CALL, replyExchange(MODEL, { id: "02", text: "The total is n/a." })] },
    () => runAgent(
      { name: "Billing helper", instructions: "Report invoice totals.", model: MODEL, tools: [getInvoice] },
      "What is the total of INV-7?"
    )
  );
  assert.equal(result.content, "The total is n/a.");
  assert.equal(result.contextRot, undefined);
});
