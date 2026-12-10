// Shopify: an agent finds an order, then adds a note to it. The reads run freely; the note waits for
// approveTool, which here approves order notes and refuses every other write.
/// <reference lib="dom.iterable" />
import { createShopifyTools, runAgent } from "@omega/core";

export async function main(env: Record<string, string | undefined> = process.env) {
  const token = env.SHOPIFY_ACCESS_TOKEN;
  const shop = env.SHOPIFY_SHOP;
  if (!token || !shop) throw new Error("Set SHOPIFY_SHOP to the my-shop of my-shop.myshopify.com and SHOPIFY_ACCESS_TOKEN to an Admin API token.");
  const shopify = createShopifyTools({ shop, token }); // (1)

  const result = await runAgent(
    {
      name: "Store",
      instructions: "Look the order up before you write anything. Add only the note the user asks for.",
      model: "openai:gpt-4o-mini",
      tools: shopify
    },
    "Find the order #1077 and add the note: packed and ready to ship.",
    {
      approveTool: (request) => {
        const approved = request.toolName === "shopify_add_order_note"; // (2)
        console.log(`approval: ${request.toolName} (${request.risk}) ${approved ? "yes" : "no"}`);
        return { approved, reason: approved ? "order notes are allowed" : "needs a person" };
      }
    }
  );
  for (const call of result.toolResults) console.log(`${call.name}: ${call.ok ? "ok" : "refused"}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
