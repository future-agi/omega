// Keyless test for cookbook 02. Run: node --test examples/cookbook/02-tool-calling-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, test } from "node:test";
import { scriptedModel } from "@omega/core/testing";
import { createModel, quoteOrder, runPricingAgent } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

// Spy on the quote_order body so the tests can prove a rejected call never reached it.
let quoteBodyInputs;
const originalExecute = quoteOrder.execute;
beforeEach(() => {
  quoteBodyInputs = [];
  quoteOrder.execute = (input, context) => {
    quoteBodyInputs.push(input);
    return originalExecute(input, context);
  };
});
afterEach(() => {
  quoteOrder.execute = originalExecute;
});

test("both tools run, the bad call is rejected before the tool body, and the retry succeeds", async () => {
  const model = createModel();
  const result = await runPricingAgent({ model });

  assert.equal(model.calls, 3);
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name), ["get_price", "quote_order"]);

  const [price, rejected, quote] = result.toolResults;
  assert.equal(result.toolResults.length, 3);

  assert.equal(price.name, "get_price");
  assert.equal(price.ok, true);
  assert.deepEqual(price.content, { sku: "widget", unitPriceUsd: 12.5 });

  assert.equal(rejected.name, "quote_order");
  assert.equal(rejected.ok, false);
  assert.equal(rejected.content, null);
  assert.match(rejected.error, /^Invalid input for quote_order: input\.quantity must be an? integer\./);

  assert.equal(quote.name, "quote_order");
  assert.equal(quote.ok, true);
  assert.deepEqual(quote.content, { sku: "widget", quantity: 3, unitPriceUsd: 12.5, subtotalUsd: 37.5, taxUsd: 3, totalUsd: 40.5 });

  // The tool body ran once, for the valid retry only. (The runtime also hands the body a `callId`.)
  assert.deepEqual(quoteBodyInputs.map(({ callId, ...args }) => args), [{ sku: "widget", quantity: 3, taxPercent: 8 }]);

  // The model saw the rejection (and why) before it retried.
  const shownAfterTurn1 = model.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  assert.deepEqual(shownAfterTurn1[0], { sku: "widget", unitPriceUsd: 12.5 });
  assert.equal(shownAfterTurn1[1].ok, false);
  assert.match(shownAfterTurn1[1].error, /quantity must be an? integer/);

  assert.equal(result.content, "One widget is $12.50. Three widgets come to $37.50 plus $3.00 tax: $40.50 in total.");
});

test("usage is summed over every model call in the run", async () => {
  const result = await runPricingAgent({ model: createModel() });
  assert.equal(result.usage.inputTokens, 210 + 305 + 372);
  assert.equal(result.usage.outputTokens, 38 + 22 + 31);
  assert.equal(result.usage.totalTokens, 248 + 327 + 403);
});

test("an unknown SKU, a zero quantity and an out-of-range tax are all rejected in one error", async () => {
  const model = scriptedModel({
    id: "scripted-bad-order",
    turns: [
      { content: "", toolCalls: [{ id: "c1", name: "quote_order", arguments: { sku: "sprocket", quantity: 0, taxPercent: 80 } }] },
      "I can't quote that order."
    ]
  });
  const result = await runPricingAgent({ model, question: "Quote zero sprockets at 80% tax." });

  assert.equal(result.toolResults.length, 1);
  const [rejected] = result.toolResults;
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /input\.sku must be one of "widget", "gadget", "gizmo"/);
  assert.match(rejected.error, /input\.quantity must be >= 1/);
  assert.match(rejected.error, /input\.taxPercent must be <= 25/);
  assert.deepEqual(quoteBodyInputs, []);
  assert.equal(result.content, "I can't quote that order.");
});

test("maxTurns: 1 caps the run at one tool turn plus one answer turn with tools switched off", async () => {
  const model = scriptedModel({
    id: "scripted-one-turn",
    turns: [
      {
        content: "",
        toolCalls: [
          { id: "p", name: "get_price", arguments: { sku: "gadget" } },
          { id: "q", name: "quote_order", arguments: { sku: "gadget", quantity: 2, taxPercent: 10 } }
        ]
      },
      "Two gadgets cost $15.95 with tax."
    ]
  });
  const result = await runPricingAgent({ model, question: "Two gadgets with 10% tax?", maxTurns: 1 });

  assert.equal(model.calls, 2);
  assert.equal(model.requests[1].toolChoice, "none");
  assert.deepEqual(result.toolResults.map((item) => [item.name, item.ok]), [["get_price", true], ["quote_order", true]]);
  assert.equal(result.toolResults[1].content.totalUsd, 15.95);
  assert.equal(result.content, "Two gadgets cost $15.95 with tax.");
});

test("node examples/cookbook/02-tool-calling-agent/index.mjs prints the answer and the rejected call", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: One widget is \$12\.50\. Three widgets come to \$37\.50 plus \$3\.00 tax: \$40\.50 in total\.$/m);
  assert.match(run.stdout, /^tool quote_order ok=false -> Invalid input for quote_order: input\.quantity must be an? integer/m);
  assert.match(run.stdout, /^usage: \{"inputTokens":887,"outputTokens":91,"totalTokens":978\}$/m);
});
