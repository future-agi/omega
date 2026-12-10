// `output`: the contract is appended to the instructions and the schema is kept in the metadata.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./output.ts";

const SCHEMA = { additionalProperties: false, properties: { category: { enum: ["billing", "bug", "other"], type: "string" } }, required: ["category"], type: "object" };

test("agent({ output }) appends the contract to the instructions and records the schema", () => {
  const spec = main();
  assert.equal(
    spec.instructions,
    [
      "Classify the support ticket.",
      "Structured output contract:",
      "Return only valid JSON matching this JSON Schema. Do not wrap it in Markdown.",
      JSON.stringify(SCHEMA)
    ].join("\n\n")
  );
  assert.deepEqual(spec.metadata, { omega: { framework: { output: { schema: SCHEMA } } } });
});
