// McpHttpClientOptions: `requestTimeoutMs` and `maxResponseBytes` bound each request; values out
// of range throw when the client is built.
import { McpHttpClient } from "@omega/core";

async function listOrError(client: McpHttpClient): Promise<string> {
  return client.listTools().then(
    (tools) => `${tools.length} tools`,
    (error: Error) => error.message
  );
}

export async function main(slowUrl: string, bigUrl: string) {
  const slow = new McpHttpClient({ url: slowUrl, requestTimeoutMs: 200 }); // (1)
  const big = new McpHttpClient({ url: bigUrl, maxResponseBytes: 4096 }); // (2)
  let invalid: string;
  try {
    new McpHttpClient({ url: slowUrl, requestTimeoutMs: 10 * 60_000 }); // (3)
    invalid = "built";
  } catch (error) {
    invalid = (error as Error).message;
  }
  return { slow: await listOrError(slow), big: await listOrError(big), invalid };
}

if (process.argv[1] === import.meta.filename) console.log(await main("http://127.0.0.1:1/mcp", "http://127.0.0.1:1/mcp"));
