// standardSchemaParser with a Zod 4 schema: the reply is read as JSON, checked by the schema, and the schema's output comes back, so the default has run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OutputParserError } from "@omega/core";
import { contact, contactParser } from "./standard-schema-parser.ts";

test("the example's contact has the schema's default tags", () => {
  assert.deepEqual(contact, { name: "Ada Lovelace", email: "ada@example.com", tags: [] });
});

test("the parser shows the input side of the schema and rejects a reply the schema refuses", async () => {
  assert.match(contactParser.formatInstructions(), /"required":\["name","email"\]/);
  assert.deepEqual(await contactParser.parse('{"name": "Ada", "email": "ada@example.com", "tags": ["math"]}'), {
    name: "Ada",
    email: "ada@example.com",
    tags: ["math"]
  });
  await assert.rejects(contactParser.parse('{"name": "Ada", "email": "not an address"}'), OutputParserError);
});
