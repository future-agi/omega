// OpenApiRetryPolicy: `retryOnMethods` lets a POST be retried, and `retryOnNetworkError` retries a
// request that got no response at all.
import { apiTools, type ToolExecutionContext } from "@omega/core";
import { SHOP_API } from "../shop-api.ts";

export async function main(baseUrl: string, context: ToolExecutionContext) {
  const [createOrder] = apiTools(SHOP_API, {
    baseUrl,
    credentials: { bearerAuth: "sk-demo" },
    includeOperation: (operation) => operation.operationId === "createOrder",
    retry: {
      attempts: 2,
      retryDelayMs: 50,
      retryOnMethods: ["POST"], // (1)
      retryOnNetworkError: true // (2)
    }
  });
  return createOrder!.execute({ body: { sku: "mug", qty: 1 } }, context); // (3)
}

if (process.argv[1] === import.meta.filename) console.log(await main("http://127.0.0.1:8080/v1", {} as ToolExecutionContext));
