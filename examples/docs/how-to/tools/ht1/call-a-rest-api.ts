// How-to "Call a REST API": turn an OpenAPI document into tools, keep the admin operations out, send
// the API key from the environment, and ask a person before any write. Each `### Step` on the page
// includes one range of this file, in order.
import { readFileSync } from "node:fs";
import { apiTools, runAgent, type JsonObject } from "@omega/core";

// Step 1: load the API's OpenAPI document.
export const ORDERS_API = JSON.parse(
  readFileSync(new URL("./orders-api.json", import.meta.url), "utf8")
) as JsonObject;

// Step 2: turn its operations into tools.
export function ordersTools(baseUrl = "https://orders.example.com/v1") {
  return apiTools(ORDERS_API, {
    baseUrl, // (1)
    namePrefix: "orders_", // (2)
    credentials: { ordersKey: { env: "ORDERS_API_KEY" } }, // (3)
    includeOperation: (operation) => !operation.tags.includes("admin") // (4)
  });
}

// Step 3: run the agent, and ask a person before every write.
export async function main(baseUrl?: string) {
  const tools = ordersTools(baseUrl);
  console.log(`tools: ${tools.map((t) => `${t.name} (${t.annotations?.risk})`).join(", ")}`);
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Look the order up before you change it, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools
    },
    "Order A-2 arrived broken. Refund it in full.",
    {
      approveTool: (request) => { // (1)
        console.log(`approval asked: ${request.toolName} ${JSON.stringify(request.arguments)}`);
        return { approved: true, reviewerId: "support-lead" }; // (2)
      }
    }
  );
  for (const call of result.toolResults) {
    const response = call.content as { status: number; body: unknown }; // (3)
    console.log(`${call.name} -> ${response.status} ${JSON.stringify(response.body)}`);
  }
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
