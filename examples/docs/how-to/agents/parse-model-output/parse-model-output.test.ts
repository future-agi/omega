// Tests for the parse-model-output how-to: each step on its own, then the repair against a
// recorded OpenAI reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OutputParserError } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { REPAIRED, fixture } from "./check.ts";
import { contactParser, main, preview, readContact } from "./parse-model-output.ts";

test("step 1: the parser shows the schema in its format instructions", () => {
  assert.match(contactParser.formatInstructions(), /^Return only JSON that matches this JSON Schema/);
  assert.ok(contactParser.formatInstructions().includes('"required":["name","email","tags"]'));
});

test("step 2: a fenced or prose-wrapped reply parses; a schema break names its path", () => {
  const contact = { name: "Ada", email: "ada@example.com", tags: [] };
  assert.deepEqual(readContact("```json\n" + JSON.stringify(contact) + "\n```"), contact);
  assert.deepEqual(readContact(`Here it is: ${JSON.stringify(contact)}`), contact);
  assert.equal(readContact('{"name": "Ada", "email": "not an address", "tags": []}'), "rejected at /email");
  assert.throws(() => readContact("no JSON at all"), OutputParserError);
});

test("step 3: the repair prompt carries the instructions, the error and the failing reply", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay(fixture, () => main());
  assert.deepEqual(result, { value: REPAIRED, attempts: 1 });
  const prompt = requests[0]!.view.messages.at(-1)!.text;
  assert.match(prompt, /Format instructions:\nReturn only JSON that matches this JSON Schema/);
  assert.match(prompt, /The output below was rejected: Output does not match the schema at \/tags\./);
  assert.ok(prompt.includes('Saved: {"name": "Ada Lovelace", "email": "ada@example.com"}'));
});

test("step 4: a partial reply previews the fields that have arrived", () => {
  assert.deepEqual(preview('{"name": "Ada", "tags": ["ma'), { name: "Ada", tags: ["ma"] });
  assert.deepEqual(preview('{"name": "Ada", "em'), { name: "Ada" });
  assert.equal(preview(""), undefined);
});
