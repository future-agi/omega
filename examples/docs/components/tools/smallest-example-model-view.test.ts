// Pins the lines of the Tools page's "What the model sees" block, so a change to what the vendor
// receives fails here as well as in the page's output-of check.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-model-view.ts";

const SCHEMA =
  '  parameters: {"type":"object","properties":{"sku":{"type":"string"}},' +
  '"required":["sku"],"additionalProperties":false}';

test("each request carries the instructions and the tool's schema; the second adds the call and its output", async () => {
  assert.deepEqual(await main(), [
    "request 1: POST /v1/responses",
    "instructions: Call check_stock, then answer in one sentence.",
    "tool check_stock: How many units of a product are in stock.",
    SCHEMA,
    "user: Is SKU-1 in stock?",
    "",
    "request 2: POST /v1/responses",
    "instructions: Call check_stock, then answer in one sentence.",
    "tool check_stock: How many units of a product are in stock.",
    SCHEMA,
    "user: Is SKU-1 in stock?",
    'function_call call_01: check_stock {"sku":"SKU-1"}',
    'function_call_output call_01: {"sku":"SKU-1","units":12}'
  ]);
});
