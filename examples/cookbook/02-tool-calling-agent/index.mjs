/**
 * Cookbook 02: a tool-calling agent. A pricing calculator with two tools and validated inputs.
 *
 * The model asks for both tools in one turn. One of those calls has a bad argument, so the runtime
 * rejects it before the tool runs and tells the model why. The model fixes the call, then answers
 * from the tool results. runAgent returns every tool result, the rejected one included, and the
 * token usage summed over all model calls.
 *
 * Keyless by default (a scripted model plays the LLM). With OMEGA_LIVE_VERTEX=1 it runs on Gemini
 * through Vertex AI, capped at three model calls: a tool turn, an answer turn and one answer retry.
 *
 *     node examples/cookbook/02-tool-calling-agent/index.mjs
 */
import { runAgent, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";

const CATALOG_USD = { widget: 12.5, gadget: 7.25, gizmo: 40 };
const SKUS = Object.keys(CATALOG_USD);
const cents = (amount) => Math.round(amount * 100) / 100;

// 1. Two tools. The input schemas are the validation: the runtime checks every call against them
//    (types, enum, minimum, maximum) and rejects a bad call before the tool body runs.
export const getPrice = tool({
  name: "get_price",
  description: "Unit price in USD of one catalog item.",
  inputSchema: { sku: { type: "string", enum: SKUS } },
  execute: ({ sku }) => ({ sku, unitPriceUsd: CATALOG_USD[sku] })
});

export const quoteOrder = tool({
  name: "quote_order",
  description: "Price an order of one catalog item: unit price times quantity, plus sales tax, in USD.",
  inputSchema: {
    sku: { type: "string", enum: SKUS },
    quantity: { type: "integer", minimum: 1, maximum: 1000 },
    taxPercent: { type: "number", minimum: 0, maximum: 25 }
  },
  execute: ({ sku, quantity, taxPercent }) => {
    const subtotalUsd = cents(CATALOG_USD[sku] * quantity);
    const taxUsd = cents((subtotalUsd * taxPercent) / 100);
    return { sku, quantity, unitPriceUsd: CATALOG_USD[sku], subtotalUsd, taxUsd, totalUsd: cents(subtotalUsd + taxUsd) };
  }
});

// 2. The scripted model. Turn 1 calls both tools at once, passing quantity as the string "3" (a
//    real model mistake). Turn 2 retries with the integer 3. Turn 3 answers from the results.
//    The usage numbers are scripted too; a live model reports its own.
export const SCRIPTED_TURNS = [
  {
    content: "",
    toolCalls: [
      { id: "call_price", name: "get_price", arguments: { sku: "widget" } },
      { id: "call_quote", name: "quote_order", arguments: { sku: "widget", quantity: "3", taxPercent: 8 } }
    ],
    usage: { inputTokens: 210, outputTokens: 38, totalTokens: 248 }
  },
  {
    content: "",
    toolCalls: [{ id: "call_quote_retry", name: "quote_order", arguments: { sku: "widget", quantity: 3, taxPercent: 8 } }],
    usage: { inputTokens: 305, outputTokens: 22, totalTokens: 327 }
  },
  (request) => {
    const outputs = toolOutputs(request);
    const price = outputs.find((item) => item.name === "get_price").output;
    const quote = outputs.findLast((item) => item.name === "quote_order").output;
    return {
      content:
        `One widget is $${price.unitPriceUsd.toFixed(2)}. Three widgets come to $${quote.subtotalUsd.toFixed(2)} ` +
        `plus $${quote.taxUsd.toFixed(2)} tax: $${quote.totalUsd.toFixed(2)} in total.`,
      usage: { inputTokens: 372, outputTokens: 31, totalTokens: 403 }
    };
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-pricing", turns: SCRIPTED_TURNS }, maxCalls: 3 });
}

// 3. The agent. `maxTurns` bounds how many turns may call tools; after the last one the runtime asks
//    the model for an answer with tools switched off. Live runs pass maxTurns: 1: two calls, three at most.
export async function runPricingAgent({
  model = createModel(),
  question = "How much is one widget, and what do three widgets cost with 8% sales tax?",
  maxTurns
} = {}) {
  return runAgent(
    {
      name: "Pricing calculator",
      instructions:
        "You quote prices from the catalog. Never do arithmetic yourself: call get_price for unit prices and " +
        "quote_order for order totals. Call every tool you need in the same turn, then answer in one or two sentences.",
      model: model.id,
      tools: [getPrice, quoteOrder]
    },
    question,
    { providers: [model], ...(maxTurns !== undefined ? { maxTurns } : {}) }
  );
}

if (isMain(import.meta.url)) {
  const result = await runPricingAgent(isLive() ? { maxTurns: 1 } : {});
  console.log("answer:", result.content);
  for (const call of result.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} ->`, call.ok ? JSON.stringify(call.content) : call.error);
  }
  console.log("usage:", JSON.stringify(result.usage ?? null));
}
