// The shape check needs `tool`; the stale-id check needs `toolCallArguments` and
// `priorSuccessfulOutputs`; `toolCallId` and `turn` are copied onto the signal; an empty result is
// rot only when `toolResult.ok` is true.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createContextRotDetector } from "@omega/core";
import { main } from "./inspect.ts";

test("each check runs only when its fields are given", async () => {
  const { unchecked, shape, stale, known } = await main();
  assert.equal(unchecked, undefined, "no tool: the output schema is never read");
  assert.equal(shape?.kind, "shape_mismatch");
  assert.equal(
    shape?.detail,
    "Tool 'get_invoice' returned a result that violates its declared output schema: result.total must be a number."
  );
  assert.equal(stale?.kind, "dangling_reference");
  assert.deepEqual(stale?.evidence, { argPath: "/invoiceId", token: "INV-2019-0007" });
  assert.equal(known, undefined, "an id an earlier result produced is not flagged");
});

test("toolCallId and turn are copied onto the signal", async () => {
  const { shape } = await main();
  assert.equal(shape?.toolCallId, "call_2");
  assert.equal(shape?.turn, 2);
  assert.equal(shape?.toolName, "get_invoice", "the name comes from toolResult");
});

test("an empty result is rot only when it reports success", () => {
  const detector = createContextRotDetector();
  const empty = (ok: boolean) =>
    detector.inspect({ toolResult: { id: "call_1", name: "search", ok, content: [] }, toolCallId: "call_1", turn: 1 });
  assert.equal(empty(true)?.kind, "empty_result_consumed");
  assert.equal(empty(false), undefined);
});

test("without kinds, the stale-id check does not run even with its fields", () => {
  const detector = createContextRotDetector();
  const signal = detector.inspect({
    toolResult: { id: "call_2", name: "get_invoice", ok: true, content: { total: 1 } },
    toolCallId: "call_2",
    turn: 2,
    toolCallArguments: { invoiceId: "INV-2019-0007" },
    priorSuccessfulOutputs: new Map()
  });
  assert.equal(signal, undefined);
});
