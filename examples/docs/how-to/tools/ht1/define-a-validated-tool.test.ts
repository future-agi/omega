// How-to "Define a validated tool": the schema reaches the model, a call that breaks it never reaches
// `execute`, the model reads why and calls again, and a registry you build validates on request.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolExecutionContext } from "@omega/core";
import { main as check } from "./define-a-validated-tool-check.ts";
import { quoteDesk, quoteOrder, registryCall } from "./define-a-validated-tool.ts";

test("step 1: the shorthand map becomes a closed object schema with every key required", () => {
  assert.deepEqual(quoteOrder.inputSchema, {
    type: "object",
    properties: {
      sku: { type: "string", enum: ["widget", "gadget"] },
      quantity: { type: "integer", minimum: 1, maximum: 100 }
    },
    additionalProperties: false,
    required: ["sku", "quantity"]
  });
});

test("step 2: the agent carries the tool and the model id", () => {
  assert.deepEqual(quoteDesk.tools.map((t) => t.name), ["quote_order"]);
  assert.equal(quoteDesk.spec.model, "openai:gpt-4o-mini");
});

test("check that it works: the bad call is refused before execute, the retry runs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran: unknown[] = [];
  const original = quoteOrder.execute;
  t.mock.method(quoteOrder, "execute", (input: { sku: string; quantity: number }, context: ToolExecutionContext) => {
    ran.push(input.sku);
    return original(input, context);
  });
  const { result, requests } = await check();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'quote_order ok=false -> Invalid input for quote_order: input.sku must be one of "widget", "gadget". ' +
      "Fix the arguments and call the tool again.",
    'quote_order ok=true -> {"sku":"widget","quantity":3,"totalUsd":37.5}',
    "answer: Three widgets cost $37.50."
  ]);
  assert.deepEqual(ran, ["widget"], "execute ran once, for the valid call only");

  // What the model was shown: the schema on the first request, the refusal on the second.
  const offered = (requests[0]!.body.tools as { name: string; description: string; parameters: unknown }[])[0]!;
  assert.equal(offered.name, "quote_order");
  assert.equal(offered.description, quoteOrder.description);
  assert.deepEqual(offered.parameters, quoteOrder.inputSchema);
  assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[0]!.output), {
    ok: false,
    error: result.toolResults[0]!.error
  });
});

test("variation: a registry built with validateInput refuses the call without running it", async () => {
  const refused = await registryCall({} as ToolExecutionContext);
  assert.equal(refused.ok, false);
  assert.equal(
    refused.error,
    "Invalid input for quote_order: input.quantity must be >= 1. Fix the arguments and call the tool again."
  );
});
