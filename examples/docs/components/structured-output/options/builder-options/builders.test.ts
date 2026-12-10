// The builders' output, and what each option changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonSchema } from "@omega/core";
import { main } from "./builders.ts";

test("each builder and option produces the schema the page describes", () => {
  const { invoice, lineItems, tags, place, scores, order, misread } = main();

  assert.deepEqual(invoice.schema, {
    type: "object",
    properties: { vendor: { type: "string" }, total: { type: "number" }, note: { type: "string" } },
    required: ["vendor", "total"],
    additionalProperties: true
  });
  assert.equal(invoice.description, "One invoice, as printed.");
  assert.equal("description" in (invoice.schema ?? {}), false, "the description is the contract's, not the schema's");

  assert.deepEqual(lineItems.schema, {
    type: "array",
    items: {
      type: "object",
      properties: { sku: { type: "string" }, quantity: { type: "integer" } },
      required: ["sku", "quantity"],
      additionalProperties: false
    }
  });
  assert.deepEqual(tags.schema, { type: "array", items: { type: "string" } });
  assert.deepEqual(tags.parse?.(["Urgent", "VIP"]), ["urgent", "vip"]);

  assert.deepEqual(place, { type: "object", properties: { city: { type: "string" } }, additionalProperties: false, description: "A place." });
  assert.equal("required" in place, false, "required: [] leaves every key optional");
  assert.deepEqual(scores, { type: "array", items: { type: "number" }, description: "Scores from 0 to 1." });
  assert.deepEqual(order, {
    type: "object",
    properties: { id: { type: "string" }, lines: { type: "array", items: { type: "string" } }, paid: { type: "boolean" } },
    required: ["id", "lines", "paid"],
    additionalProperties: false
  });
  assert.deepEqual(misread, { id: "string", items: ["string"] }, "a key named `items` makes the map read as a schema");
});

test("array shorthand takes exactly one item", () => {
  assert.throws(() => jsonSchema(["string", "number"]), { message: "Array structured-output shorthand must contain exactly one item schema." });
});
