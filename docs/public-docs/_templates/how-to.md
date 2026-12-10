# Look up a price with a tool
<!-- page: type=how-to status=ready backed-by=examples/docs/_templates/how-to/steps.ts -->

Give an agent a tool that looks up a price, when the model has to answer from data it does not have.

<!-- TEMPLATE: The title is an imperative task. The lead is one sentence: the goal, and when you would want it. backed-by names the recipe or example the steps include, which CI must run. Budget: 800 words. -->

## Before you start

- A built checkout: `pnpm install && pnpm build` at the repository root.
- Read [Tools](../components/tools.md) first.

## Steps

<!-- TEMPLATE: Each step is at most 80 words and includes one contiguous line range of the backing file. -->

<!-- steps -->
### Define the tool

The input schema says the tool takes one string, `item`.

<!-- include: examples/docs/_templates/how-to/steps.ts#L7-L12 -->
```ts
export const lookupPrice = tool({
  name: "lookup_price",
  description: "Look up the unit price of an item, in dollars.",
  inputSchema: { item: "string" },
  execute: ({ item }: { item: string }) => ({ item, price: item === "widget" ? 10 : 7.5 })
});
```

### Give it to an agent

<!-- include: examples/docs/_templates/how-to/steps.ts#L15-L20 -->
```ts
export const pricing = agent({
  name: "Pricing",
  instructions: "Use lookup_price, then reply with the price.",
  model: "openai:gpt-4o-mini",
  tools: [lookupPrice]
});
```

### Run the agent

<!-- include: examples/docs/_templates/how-to/steps.ts#L23-L27 -->
```ts
export async function main() {
  const result = await runAgent(pricing, "How much is one widget?");
  console.log(result.content);
  return result;
}
```
<!-- /steps -->

## Check that it works

<!-- TEMPLATE: The command, with the test that runs it, then its output, re-run by CI. The check script runs the task against recorded responses (examples/docs/_templates/how-to/check.ts). -->

<!-- verified-by: examples/docs/_templates/how-to/check.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/_templates/how-to/check.ts
```

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/_templates/how-to/check.ts -->
```text
One widget costs $10.
```

## If something goes wrong

- [Model provider errors](../help/troubleshooting/model-provider-errors.md): the provider rejects the key or the model.
- [Tools and MCP](../help/troubleshooting/tools-and-mcp.md): the model calls a tool with bad arguments.

## Related

<!-- cards -->
- [Tools](../components/tools.md): every option of a tool.
- [Cookbook 02](../../../examples/cookbook/02-tool-calling-agent/README.md): a tool-calling agent with two tools.
<!-- /cards -->
