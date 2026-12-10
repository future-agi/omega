// OmegaApiToolsOptions: `baseUrl`, `serverVariables`, `namePrefix` and `defaultHeaders` decide
// where each request goes, what the tools are called, and the headers every request carries.
import { apiTools, type JsonObject, type ToolExecutionContext } from "@omega/core";
import { SHOP_API } from "../shop-api.ts";

export async function main(port: number, context: ToolExecutionContext) {
  const staged: JsonObject = {
    ...SHOP_API,
    servers: [
      { url: "http://127.0.0.1:{port}/{version}", variables: { version: { default: "v1" } } }
    ]
  };
  const tools = apiTools(staged, {
    serverVariables: { port: String(port) }, // (1)
    namePrefix: "shop_", // (2)
    defaultHeaders: { "user-agent": "billing-agent/2.1" }, // (3)
    credentials: { bearerAuth: "sk-demo" }
  });
  const status = tools.find((tool) => tool.name === "shop_status")!;
  const reply = await status.execute({}, context); // (4)

  const direct = apiTools(SHOP_API, { baseUrl: `http://127.0.0.1:${port}/v1` }); // (5)
  return { names: tools.map((tool) => tool.name), reply, direct: direct.length };
}

if (process.argv[1] === import.meta.filename) console.log(await main(8080, {} as ToolExecutionContext));
