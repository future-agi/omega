// Pins the lines the structured-output page's output blocks show, one test per script.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as handoffEmpty } from "./handoff-empty-output.ts";
import { main as runAgentText } from "./run-agent-text-output.ts";
import { main as typedValue } from "./typed-value-output.ts";
import { main as validation } from "./validation-output.ts";
import { main as withTools } from "./with-tools-output.ts";
import { main as zod } from "./zod-output.ts";
import { main as zodTransform } from "./zod-transform-output.ts";

test("typed-value-output.ts", async () => {
  assert.deepEqual(await typedValue(), [
    'ticket: {"category":"billing","priority":2,"summary":"Charged twice for order A-1042."}',
    "urgent: false"
  ]);
});

test("validation-output.ts", async () => {
  assert.deepEqual(await validation(), [
    "broken:",
    "  $.quantity must be >= 1",
    "  $.sku must match the pattern ^SKU-[0-9]+$",
    '  $.status must be one of ["open","closed"]',
    "  $.tags must have at most 2 item(s)",
    "  $.extra is not allowed",
    "patternOnly:",
    "  $.sku must match the pattern ^SKU-[0-9]+$"
  ]);
});

test("with-tools-output.ts", async () => {
  assert.deepEqual(await withTools(), [
    'tool lookup_order ok=true -> {"orderId":"A-1042","status":"shipped","eta":"2 October"}',
    'value: {"orderId":"A-1042","status":"shipped","eta":"2 October"}',
    "validation passed: true, model calls: 2"
  ]);
});

test("zod-output.ts", async () => {
  assert.deepEqual(await zod(), [
    "repair turn: Your last reply was rejected: Structured output failed validation: $.totalCents: totalCents must equal the sum of lines",
    'refund: {"orderId":"A-1042","lines":[1250,3000],"totalCents":4250}',
    "repairs: 1"
  ]);
});

test("zod-transform-output.ts", async () => {
  assert.deepEqual(await zodTransform(), ['model wrote: {"cents":4250}', 'value:       {"usd":42.5}']);
});

test("run-agent-text-output.ts", async () => {
  assert.deepEqual(await runAgentText(), ['content: {"category":"feature request"}', "type: string"]);
});

test("handoff-empty-output.ts", async () => {
  assert.deepEqual(await handoffEmpty(), [
    'runJson value: {"refund":true,"reply":"Refunded the duplicate charge on order A-1042."}',
    'handoff chain: ["triage","billing"]',
    "with maxHandoffs 0: Structured output expected JSON, but the model returned empty content.",
    "model calls: 3"
  ]);
});
