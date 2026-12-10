// The shorthand's expansions, including the silent pass-through of a map with a keyword key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./shorthand.ts";

const closed = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false
});

test("a map becomes a closed object with every key required; values nest", () => {
  const schemas = main();
  assert.deepEqual(schemas.flat, closed({ title: { type: "string" }, priority: { type: "integer" }, urgent: { type: "boolean" } }));
  assert.deepEqual(
    schemas.nested,
    closed({
      orderId: { type: "string" },
      address: closed({ street: { type: "string" }, city: { type: "string" } }),
      skus: { type: "array", items: { type: "string" } },
      speed: { type: "string", enum: ["standard", "express"] }
    })
  );
});

test("a map with a JSON Schema keyword as a key is passed through unexpanded; jsonObjectSchema expands it", () => {
  const schemas = main();
  assert.deepEqual(schemas.keyword, { cartId: "string", items: ["string"] });
  assert.deepEqual(schemas.fixed, closed({ cartId: { type: "string" }, items: { type: "array", items: { type: "string" } } }));
});

test("the $params wrapper names keyword parameters, expanded like any map", () => {
  assert.deepEqual(main().wrapped, closed({ cartId: { type: "string" }, items: { type: "array", items: { type: "string" } } }));
});

test("no inputSchema means a tool that takes no arguments", () => {
  assert.deepEqual(main().none, { type: "object", properties: {}, additionalProperties: false });
});
