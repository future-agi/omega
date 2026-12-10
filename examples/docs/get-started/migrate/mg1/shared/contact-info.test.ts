// runJson shows the model the schema in its instructions, parses the reply and validates it. On
// openai: the request also carries the schema as OpenAI's own format, text.format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../../../_shared/models.ts";
import { main as output } from "./contact-info-output.ts";
import { main } from "./contact-info.ts";
import { CONTACT, CONTACT_JSON } from "./replies.ts";

test("the value is the parsed, validated object", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: CONTACT }, main);
  assert.deepEqual(result.value, { name: "John Doe", email: "john@example.com", phone: "(555) 123-4567" });
  assert.equal(result.validation.passed, true);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[CONTACT_JSON]]);
});

test("the schema is appended to the instructions, and sent as OpenAI's text.format", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: CONTACT }, main);
  const system = requests[0]!.view.system;
  assert.ok(system.startsWith("Extract the contact details from the text.\n\nStructured output contract:"));
  assert.ok(system.includes('"required":["name","email","phone"]'));
  assert.deepEqual(Object.keys(requests[0]!.body).sort(), ["input", "instructions", "model", "service_tier", "stream", "text"]);
  assert.equal((requests[0]!.body.text as { format: { type: string } }).format.type, "json_schema");
});

test("a reply missing a field gets one repair turn, then throws", async (t) => {
  t.mock.method(console, "log", () => {});
  const text = '{"name":"John Doe","email":"john@example.com"}';
  const partial = [replyExchange(MODELS.openai, { id: "01", text }), replyExchange(MODELS.openai, { id: "02", text })];
  await assert.rejects(withReplay({ exchanges: partial }, main), /^OmegaStructuredOutputError: Structured output failed validation: /);
});

test("the output script prints the value", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[CONTACT_JSON]]);
});
