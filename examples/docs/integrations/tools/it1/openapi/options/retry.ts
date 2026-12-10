// OmegaApiToolsOptions: `retry` sends a request again when it fails with a status worth retrying.
import { apiTools, type ToolExecutionContext } from "@omega/core";
import { SHOP_API } from "../shop-api.ts";

export async function main(baseUrl: string, context: ToolExecutionContext) {
  const [status] = apiTools(SHOP_API, {
    baseUrl,
    includeOperation: (operation) => operation.operationId === "status",
    retry: {
      attempts: 3, // (1)
      retryDelayMs: 50, // (2)
      maxRetryDelayMs: 1_000,
      retryOnStatuses: [429, 503], // (3)
      respectRetryAfter: true // (4)
    }
  });
  return status!.execute({}, context); // (5)
}

if (process.argv[1] === import.meta.filename) console.log(await main("http://127.0.0.1:8080/v1", {} as ToolExecutionContext));
