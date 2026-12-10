// Tests for the typed-JSON how-to: what the model is shown, what is checked, and the one repair
// turn, against recorded OpenAI replies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { OFF_SCHEMA, VALID, fixture } from "./check.ts";
import { jsonObjectOutput } from "@omega/core";
import { isUrgent, main, refundOutput, ticketOutput, triage, triageApp } from "./typed-json.ts";

const reply = (value: unknown, id = "01") => replyExchange(MODELS.openai, { id, text: JSON.stringify(value) });

test("step 1: the contract requires every field and refuses any other", () => {
  assert.deepEqual(ticketOutput.schema?.required, ["category", "priority", "summary"]);
  assert.equal(ticketOutput.schema?.additionalProperties, false);
});

test("step 2: the model is shown the schema with the agent's instructions, and OpenAI gets it as text.format", async () => {
  const { requests } = await withReplay({ exchanges: [reply(VALID)] }, () => triage(triageApp(), "Charged twice."));
  const { system } = requests[0]!.view;
  assert.match(system, /^Classify the support ticket\. Priority 1 is the most urgent\.\n\nStructured output contract:/);
  assert.ok(system.includes(JSON.stringify(ticketOutput.schema)), "the whole schema, as runJson checks it");
  const format = (requests[0]!.body.text as { format: { type: string; strict: boolean } }).format;
  assert.deepEqual([format.type, format.strict], ["json_schema", true], "OpenAI enforces the schema while the model writes");
});

test("check that it works: an off-schema reply is refused, the repair turn carries the error, the value is typed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay(fixture, main);
  assert.deepEqual(result, VALID);
  assert.equal(requests.length, 2);
  assert.match(requests[1]!.view.messages.at(-1)!.text, /Your last reply was rejected: Structured output failed validation: \$\.category must be one of/);
  assert.equal(log.mock.calls.length, 2);
});

test("a valid first reply needs no repair turn", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [reply(VALID)] }, main);
  assert.deepEqual(result, VALID);
  assert.equal(requests.length, 1);
  assert.equal(log.mock.calls.length, 1);
});

test("the repair turn is made once: a second bad reply throws", async (t) => {
  t.mock.method(console, "log", () => {});
  await assert.rejects(
    withReplay({ exchanges: [reply(OFF_SCHEMA), reply({ ...VALID, priority: 7 }, "02")] }, main),
    /^OmegaStructuredOutputError: Structured output failed validation: \$\.priority must be <= 3/
  );
});

test("a reply that is not JSON gets the repair turn too", async (t) => {
  t.mock.method(console, "log", () => {});
  const prose = replyExchange(MODELS.openai, { id: "01", text: "It is a billing ticket." });
  const { result } = await withReplay({ exchanges: [prose, reply(VALID, "02")] }, main);
  assert.deepEqual(result, VALID);
});

test("a vendor error gets no repair turn", async (t) => {
  t.mock.method(console, "log", () => {});
  const unauthorized = {
    request: { method: "POST", url: "https://api.openai.com/v1/responses" },
    response: { status: 500, json: { error: { message: "The server had an error." } } }
  };
  await assert.rejects(withReplay({ exchanges: [unauthorized] }, main), /failed: 500 /);
});

test("variation: a contract passed to one call replaces the agent's, for that call only", async () => {
  const { result, requests } = await withReplay({ exchanges: [reply({ urgent: true })] }, () =>
    isUrgent(triageApp(), "The site is down for every customer."));
  assert.equal(result, true);
  assert.match(requests[0]!.view.system, /"urgent":\{"type":"boolean"\}/);
  assert.doesNotMatch(requests[0]!.view.system, /"category"/);
});

test("variation: an optional field may be left out; a nested list of objects is checked item by item", async () => {
  assert.deepEqual(refundOutput.schema, {
    type: "object",
    properties: {
      orders: {
        type: "array",
        items: {
          type: "object",
          properties: { id: { type: "string" }, amount: { type: "number" } },
          required: ["id", "amount"],
          additionalProperties: false
        }
      },
      reason: { type: "string", description: "Why the customer wants a refund." }
    },
    additionalProperties: false,
    required: ["orders"]
  });
  const refund = { orders: [{ id: "A-1042", amount: 42.5 }] };
  const { result, requests } = await withReplay({ exchanges: [reply(refund)] }, () =>
    triageApp().runJson("Refund order A-1042.", { output: refundOutput }));
  assert.deepEqual(result.value, refund, "no reason: it is optional");
  assert.ok(requests[0]!.view.system.includes(JSON.stringify(refundOutput.schema)), "the model is shown the whole schema");
  assert.ok(requests[0]!.view.system.includes("Why the customer wants a refund."), "field descriptions included");
});

test("variation: a key the contract does not list, or a missing nested field, fails the check", async () => {
  const ask = (value: unknown) =>
    withReplay({ exchanges: [reply(value), reply(value, "02")] }, () => triageApp().runJson("Refund order A-1042.", { output: refundOutput }));
  await assert.rejects(ask({ orders: [{ id: "A-1042", amount: 42.5 }], urgent: true }), {
    message: "Structured output failed validation: $.urgent is not allowed"
  });
  await assert.rejects(ask({ orders: [{ id: "A-1042" }] }), {
    message: "Structured output failed validation: $.orders[0].amount is required"
  });
});

test("limits: a shorthand map with a key named type is read as a JSON Schema, not as a nested object", () => {
  const output = jsonObjectOutput({ item: { type: "string", size: "integer" } });
  assert.deepEqual(output.schema?.properties, { item: { type: "string", size: "integer" } });
});
