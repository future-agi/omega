// The structured-output page's smallest example, its output script and its "What the model sees"
// script, against a recorded OpenAI reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { describeRequests, TICKET_JSON, TICKET_REPLIES } from "./replies.ts";
import { main as modelView } from "./smallest-example-model-view.ts";
import { main as output } from "./smallest-example-output.ts";
import { main } from "./smallest-example.ts";

const SCHEMA =
  '{"additionalProperties":false,"properties":{"category":{"enum":["billing","bug","other"],"type":"string"},' +
  '"priority":{"maximum":3,"minimum":1,"type":"integer"},"summary":{"maxLength":80,"type":"string"}},' +
  '"required":["category","priority","summary"],"type":"object"}';

const WIRE_SCHEMA =
  '{"additionalProperties":false,"properties":{"category":{"enum":["billing","bug","other"],"type":"string"},' +
  '"priority":{"maximum":3,"minimum":1,"type":"integer"},"summary":{"type":"string"}},' +
  '"required":["category","priority","summary"],"type":"object"}';

test("runJson returns the parsed, validated value, and asks OpenAI to enforce the schema", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: TICKET_REPLIES }, main);

  assert.deepEqual(result.value, { category: "billing", priority: 2, summary: "Charged twice for order A-1042." });
  assert.deepEqual(result.json, result.value, "with no parse, value is the parsed JSON");
  assert.deepEqual(result.validation.passed, true);
  assert.equal(result.run.content, TICKET_JSON);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[TICKET_JSON]]);
  assert.deepEqual(Object.keys(requests[0]!.body).sort(), ["input", "instructions", "model", "service_tier", "stream", "text"]);
  assert.deepEqual(requests[0]!.body.text, {
    format: { type: "json_schema", name: "ticket-triage", schema: JSON.parse(WIRE_SCHEMA), strict: true }
  });
  assert.equal(result.repairs, 0);
});

test("the output script prints the value", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[TICKET_JSON]]);
});

test("the model sees the contract appended to the instructions, with the exact schema runJson checks", async () => {
  assert.equal((await modelView()).join("\n"), [
    "request 1: gpt-4o-mini",
    "system: Classify the support ticket. Priority 1 is the most urgent.",
    "",
    "Structured output contract:",
    "",
    "Return only valid JSON matching this JSON Schema. Do not wrap it in Markdown.",
    "",
    SCHEMA,
    "tools: (none)",
    `format: json_schema "ticket-triage", strict: true, schema ${WIRE_SCHEMA}`,
    "user: I was charged twice for order A-1042. Please refund one."
  ].join("\n"));
  assert.equal(typeof describeRequests, "function");
});
