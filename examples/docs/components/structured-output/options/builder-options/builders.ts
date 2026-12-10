// The builders and their options: jsonObjectOutput, jsonArrayOutput and structuredOutput build an
// output spec; jsonObjectSchema, jsonArraySchema and jsonSchema build a JSON Schema.
import {
  jsonArrayOutput,
  jsonArraySchema,
  jsonObjectOutput,
  jsonObjectSchema,
  jsonSchema,
  structuredOutput
} from "@omega/core";

export function main() {
  const invoice = jsonObjectOutput(
    { vendor: "string", total: "number", note: "string" },
    {
      required: ["vendor", "total"], // (1)
      additionalProperties: true, // (2)
      description: "One invoice, as printed." // (3)
    }
  );
  const lineItems = jsonArrayOutput({ sku: "string", quantity: "integer" }); // (4)
  const tags = structuredOutput(["string"], {
    parse: (json) => (json as string[]).map((tag) => tag.toLowerCase()) // (5)
  });

  const place = jsonObjectSchema(
    { city: "string" },
    { required: [], description: "A place." } // (6)
  );
  const scores = jsonArraySchema("number", { description: "Scores from 0 to 1." });
  const order = jsonSchema({ id: "string", lines: ["string"], paid: "boolean" });
  const misread = jsonSchema({ id: "string", items: ["string"] }); // (7)

  return { invoice, lineItems, tags, place, scores, order, misread };
}

if (process.argv[1] === import.meta.filename) main();
