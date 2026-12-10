import { describe, expect, it, vi } from "vitest";
import { agent, createOmega } from "./framework.js";
import type { JsonObject, ModelProvider } from "./types.js";

// W5-B04: runJson applies `additionalProperties` with or without `properties` (a schema checks each extra
// value), and compares `const`/`enum` values by content: object keys in any order, array items in order.
// Replies are raw JSON strings so the key order the model "sent" is exactly the order written here.

function appReplying(reply: string) {
  const generate = vi.fn(async () => ({ content: reply }));
  const provider: ModelProvider = { id: "structured-validation-fixture", supports: ["text"], generate };
  const app = createOmega({
    providers: [provider],
    agents: [agent({ name: "Shape", instructions: "Return JSON.", model: provider.id, tools: [], memory: false })]
  });
  return { app, generate };
}

async function expectAccepted(reply: string, output: JsonObject): Promise<void> {
  const { app, generate } = appReplying(reply);
  const result = await app.runJson("Return the JSON.", { output, maxRepairs: 0 });
  expect(result.json).toEqual(JSON.parse(reply));
  expect(result.validation).toMatchObject({ passed: true, errors: [] });
  expect(result.repairs).toBe(0);
  expect(generate).toHaveBeenCalledTimes(1);
}

async function expectRejected(reply: string, output: JsonObject, error: string): Promise<void> {
  const { app, generate } = appReplying(reply);
  await expect(app.runJson("Return the JSON.", { output, maxRepairs: 0 })).rejects.toThrow(error);
  expect(generate).toHaveBeenCalledTimes(1);
}

const priced: JsonObject = {
  type: "object",
  properties: { fixed: { type: "string" } },
  required: ["fixed"],
  additionalProperties: { type: "number" }
};
const closedWithoutProperties: JsonObject = { type: "object", additionalProperties: false };
const stock: JsonObject = {
  type: "object",
  additionalProperties: {
    type: "object",
    properties: { qty: { type: "integer" } },
    required: ["qty"],
    additionalProperties: false
  }
};
const headers: JsonObject = {
  type: "object",
  properties: { id: { type: "string" } },
  patternProperties: { "^x-": { type: "string" } },
  additionalProperties: false
};
const pair: JsonObject = { a: 1, b: 2 };

describe("runJson exclusive bounds, if/then/else and patternProperties values", () => {
  it("rejects a value at an exclusiveMinimum", async () => {
    await expectRejected('{"qty":0}', { type: "object", properties: { qty: { type: "integer", exclusiveMinimum: 0 } } }, "$.qty must be > 0");
  });

  it("applies the then branch of a matching if", async () => {
    await expectRejected(
      '{"kind":"card"}',
      { type: "object", if: { properties: { kind: { const: "card" } }, required: ["kind"] }, then: { required: ["last4"] } },
      "$.last4 is required"
    );
  });

  it("checks the value of a key a patternProperties pattern matches", async () => {
    await expectRejected('{"id":"1","x-trace":1}', headers, "$.x-trace must be a string");
  });
});

describe("W5-B04-1 runJson additionalProperties", () => {
  it("(a) W5-B04-1 rejects an extra value that fails a schema-valued additionalProperties", async () => {
    await expectRejected('{"fixed":"ok","price":"not-a-number"}', priced, "$.price must be number, received string");
  });

  it("(a) W5-B04-1 checks extra values recursively against a nested additionalProperties schema", async () => {
    await expectRejected('{"apple":{"qty":2},"pear":{"qty":1.5}}', stock, "$.pear.qty must be integer, received number");
    await expectRejected('{"apple":{"qty":2,"note":"x"}}', stock, "$.apple.note is not allowed");
  });

  it("(b) W5-B04-1 rejects an unexpected key under additionalProperties:false without properties", async () => {
    await expectRejected('{"unexpected":1}', closedWithoutProperties, "$.unexpected is not allowed");
    await expectRejected('{"unexpected":1}', { additionalProperties: false }, "$.unexpected is not allowed");
  });

  it("(f) accepts extra values that match a schema-valued additionalProperties", async () => {
    await expectAccepted('{"fixed":"ok","price":3,"tax":0.5}', priced);
    await expectAccepted('{"apple":{"qty":2},"pear":{"qty":1}}', stock);
  });

  it("(f) accepts declared-only and empty objects, and any extra value under additionalProperties:true", async () => {
    await expectAccepted('{"fixed":"ok"}', priced);
    await expectAccepted("{}", closedWithoutProperties);
    await expectAccepted('{"fixed":"ok","anything":[1,{"x":null}]}', { ...priced, additionalProperties: true });
  });

  it("(f) still checks the declared properties next to a schema-valued additionalProperties", async () => {
    await expectRejected('{"fixed":1,"price":3}', priced, "$.fixed must be string, received number");
    await expectRejected('{"price":3}', priced, "$.fixed is required");
  });

  it("(g) treats keys patternProperties names as not additional, and still refuses other keys", async () => {
    await expectAccepted('{"id":"1","x-trace":"t"}', headers);
    await expectRejected('{"id":"1","other":"o"}', headers, "$.other is not allowed");
    const headersWithoutProperties: JsonObject = { type: "object", patternProperties: { "^x-": { type: "string" } }, additionalProperties: false };
    await expectAccepted('{"x-trace":"t"}', headersWithoutProperties);
    await expectRejected('{"x-trace":"t","other":"o"}', headersWithoutProperties, "$.other is not allowed");
  });
});

describe("W5-B04-2 runJson const and enum equality", () => {
  it("(c) W5-B04-2 accepts a const object whose root keys arrive in another order", async () => {
    await expectAccepted('{"b":2,"a":1}', { type: "object", const: pair });
  });

  it("(d) W5-B04-2 accepts an enum object whose keys arrive in another order", async () => {
    await expectAccepted('{"b":2,"a":1}', { type: "object", enum: [pair] });
    await expectAccepted('{"b":2,"a":1}', { type: "object", enum: [{ a: 0 }, pair] });
  });

  it("(e) W5-B04-2 accepts reordered keys in nested objects, objects inside arrays and property-level const", async () => {
    const nested: JsonObject = { meta: { x: 1, y: { p: true, q: null } }, tags: ["a", "b"], items: [pair] };
    const reply = '{"items":[{"b":2,"a":1}],"tags":["a","b"],"meta":{"y":{"q":null,"p":true},"x":1}}';
    await expectAccepted(reply, { type: "object", const: nested });
    await expectAccepted(reply, { type: "object", enum: [nested] });
    await expectAccepted('{"point":{"y":2,"x":1}}', { type: "object", properties: { point: { type: "object", const: { x: 1, y: 2 } } } });
  });

  it("(e) keeps array order significant: a reordered array still fails const and enum", async () => {
    await expectRejected('{"tags":["b","a"]}', { type: "object", const: { tags: ["a", "b"] } }, "$ must equal");
    await expectRejected("[2,1]", { type: "array", enum: [[1, 2]] }, "$ must be one of");
    await expectRejected('{"items":[{"a":3},{"b":2,"a":1}]}', { type: "object", const: { items: [pair, { a: 3 }] } }, "$ must equal");
  });

  it.each<{ name: string; reply: string }>([
    { name: "a different value", reply: '{"b":3,"a":1}' },
    { name: "a missing key", reply: '{"a":1}' },
    { name: "an extra key", reply: '{"b":2,"a":1,"c":3}' },
    { name: "a different nested type", reply: '{"b":"2","a":1}' }
  ])("still rejects $name against const and enum objects", async ({ reply }) => {
    await expectRejected(reply, { type: "object", const: pair }, "$ must equal");
    await expectRejected(reply, { type: "object", enum: [pair] }, "$ must be one of");
  });

  it("keeps primitive const and enum matching exact", async () => {
    await expectAccepted("null", { enum: [1, "two", null, true] });
    await expectAccepted('"two"', { const: "two" });
    await expectRejected('"1"', { enum: [1, "two", null, true] }, "$ must be one of");
    await expectRejected("{}", { const: null }, "$ must equal");
  });
});
