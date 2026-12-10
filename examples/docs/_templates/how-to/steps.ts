// Template: the code behind a how-to page. Each `### Step` on the page includes one contiguous line
// range of this file, so keep each step's code together and in page order. Export what a step
// builds, so the test can check that step on its own.
import { agent, runAgent, tool } from "@omega/sdk";

// Step 1: define the tool.
export const lookupPrice = tool({
  name: "lookup_price",
  description: "Look up the unit price of an item, in dollars.",
  inputSchema: { item: "string" },
  execute: ({ item }: { item: string }) => ({ item, price: item === "widget" ? 10 : 7.5 })
});

// Step 2: give it to an agent.
export const pricing = agent({
  name: "Pricing",
  instructions: "Use lookup_price, then reply with the price.",
  model: "openai:gpt-4o-mini",
  tools: [lookupPrice]
});

// Step 3: run the agent.
export async function main() {
  const result = await runAgent(pricing, "How much is one widget?");
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
