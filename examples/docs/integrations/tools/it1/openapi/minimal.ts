// The OpenAPI page's minimal example: an agent calls an HTTP API through tools made from its
// OpenAPI document.
import { apiTools, runAgent } from "@omega/core";
import { SHOP_API } from "./shop-api.ts";

export async function main(baseUrl = "https://shop.example.com/v1") {
  const tools = apiTools(SHOP_API, {
    baseUrl, // (1)
    credentials: { bearerAuth: { env: "SHOP_API_TOKEN" } } // (2)
  });
  const risks = tools.map((tool) => `${tool.name} (${tool.annotations?.risk})`);
  console.log(`tools: ${risks.join(", ")}`);

  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Look orders up with getOrder, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools
    },
    "Where is order A-2?"
  );
  for (const call of result.toolResults) {
    const response = call.content as { status: number; body: unknown }; // (3)
    console.log(`${call.name} -> ${response.status} ${JSON.stringify(response.body)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? undefined);
