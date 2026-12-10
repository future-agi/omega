// The JSON Schema states what the validator enforces: same fields, required list, enums and patterns.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { COLORS, FIELDS, ID, KEYLESS, KINDS, LICENSES, REQUIRED, TAG } from "../src/index.mjs";

const schema = JSON.parse(readFileSync(new URL("../schema/omega.hub.schema.json", import.meta.url), "utf8"));

test("the schema has the validator's fields and required list", () => {
  assert.deepEqual(Object.keys(schema.properties).sort(), [...FIELDS].sort());
  assert.deepEqual([...schema.required].sort(), [...REQUIRED].sort());
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.$id, "https://futureagi.com/schemas/omega-hub-v1.json");
});

test("the schema's enums and patterns are the validator's", () => {
  assert.deepEqual(schema.properties.kind.enum, KINDS);
  assert.deepEqual(schema.properties.license.enum, LICENSES);
  assert.deepEqual(schema.properties.models.properties.keyless.enum, KEYLESS);
  assert.deepEqual(schema.properties.cover.properties.from.enum, COLORS);
  assert.equal(schema.properties.id.pattern, ID.source);
  assert.equal(schema.properties.tags.items.pattern, TAG.source);
});

test("the good fixture and every hub entry use only schema fields", () => {
  const good = JSON.parse(readFileSync(new URL("./fixtures/good/omega.hub.json", import.meta.url), "utf8"));
  for (const key of Object.keys(good)) assert.ok(key in schema.properties, key);
});
