// The command behind the OpenAPI page's minimal-example output block: it starts the local shop
// server, runs minimal.ts against it and the recorded OpenAI replies, and prints what the example
// prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/it1/openapi/minimal-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./minimal.ts";
import { LOOK_UP_ORDER } from "./replies.ts";
import { startShopServer } from "./shop-server.ts";

export async function main() {
  const server = await startShopServer();
  process.env.SHOP_API_TOKEN = "docs-example-token";
  try {
    const { result } = await withReplay({ exchanges: LOOK_UP_ORDER }, () => example(server.baseUrl));
    return { result, requests: server.requests };
  } finally {
    delete process.env.SHOP_API_TOKEN;
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
