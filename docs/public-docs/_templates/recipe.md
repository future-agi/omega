# 02 · Tool-calling agent: a pricing calculator
<!-- page: type=recipe status=ready -->

Demonstrates: [Tools](../components/tools.md) · [Agents](../components/agents.md)

A pricing agent with two tools whose input schemas do the validation: the runtime rejects a bad call before the tool runs, and the model fixes it.

<!-- TEMPLATE: A recipe is a cookbook README (examples/cookbook/<nn>-<slug>/README.md), rendered in place. Its title is "NN · Title". Budget: 1,800 words. Recipes stay .mjs, and their code shows as js. -->

## Run it

Run it from your checkout, after `pnpm install && pnpm build` at the repository root.

<!-- tabs sync=run -->
<!-- tab: No API key -->
<!-- verified-by: examples/cookbook/02-tool-calling-agent/index.test.mjs -->
```bash
node examples/cookbook/02-tool-calling-agent/index.mjs
```

<!-- output-of: node examples/cookbook/02-tool-calling-agent/index.mjs -->
```text
answer: One widget is $12.50. Three widgets come to $37.50 plus $3.00 tax: $40.50 in total.
tool get_price ok=true -> {"sku":"widget","unitPriceUsd":12.5}
tool quote_order ok=false -> Invalid input for quote_order: input.quantity must be a integer. Fix the arguments and call the tool again.
tool quote_order ok=true -> {"sku":"widget","quantity":3,"unitPriceUsd":12.5,"subtotalUsd":37.5,"taxUsd":3,"totalUsd":40.5}
usage: {"inputTokens":887,"outputTokens":91,"totalTokens":978}
```
<!-- tab: Your provider -->
> [!CAUTION]
> This calls the model you name and bills that vendor's account.

Name the model as `<vendor>:<model>` in `OMEGA_LIVE_MODEL` and set that vendor's key variable. The second line runs on Vertex AI (Gemini) with a service-account key file instead. [Run the cookbook on your provider](../../../docs/public-docs/how-to/models/run-the-cookbook-on-your-provider.md) lists every vendor, its key variable and local servers.

<!-- verified-by: examples/docs/_templates/recipe/cookbook-02.live.test.ts -->
```text
OPENAI_API_KEY=... OMEGA_LIVE_MODEL=openai:gpt-4o-mini node examples/cookbook/02-tool-calling-agent/index.mjs
OMEGA_LIVE_MODEL=vertex:gemini-3.5-flash OMEGA_VERTEX_CREDS=/path/to/key.json node examples/cookbook/02-tool-calling-agent/index.mjs
```

Example output on `vertex:gemini-3.5-flash` (yours will differ):

```text
answer: One widget costs $12.50. Three widgets with an 8% sales tax cost a total of $40.50.
tool get_price ok=true -> {"sku":"widget","unitPriceUsd":12.5}
tool quote_order ok=true -> {"sku":"widget","quantity":3,"unitPriceUsd":12.5,"subtotalUsd":37.5,"taxUsd":3,"totalUsd":40.5}
usage: {"inputTokens":343,"outputTokens":71,"totalTokens":414}
```

The answer's wording and the token counts change from run to run. The live test checks what must not change: both tool calls succeed, and the total is $40.50.
<!-- /tabs -->

## How it works

<!-- TEMPLATE: Numbered H3s, each with an include from the recipe. A path:line citation goes in a <details><summary>Source</summary> block at the end of the section it supports. -->

### 1. Two tools whose schemas do the validation

<!-- include: examples/cookbook/02-tool-calling-agent/index.mjs#L24-L44 -->
```js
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
```

### 2. The agent, and how many turns it gets

`maxTurns` bounds how many turns may call tools. After the last one, the runtime asks the model for an answer with tools switched off.

<!-- include: examples/cookbook/02-tool-calling-agent/index.mjs#L82-L99 -->
```js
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
```

## Try this

- Add a third SKU to `CATALOG_USD`. The `enum` in both schemas follows it, because it is built from the catalog keys.
- Put a business rule in `quote_order`, such as a stock limit, and throw when it is broken. A thrown error also comes back as `ok: false`, but only after the body has run.

## Next

- [01 · Your first agent](../../../examples/cookbook/01-first-agent/README.md) is the one-tool version of this recipe.
- [Tools](../components/tools.md) covers every option of a tool.
