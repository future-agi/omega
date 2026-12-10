// OmegaApiToolsOptions: `fetch` replaces the function every request is sent with.
import { apiTools, type ToolExecutionContext } from "@omega/core";
import { SHOP_API } from "../shop-api.ts";

export async function main(baseUrl: string, context: ToolExecutionContext) {
  const sent: string[] = [];
  const traced: typeof fetch = (input, init) => {
    sent.push(`${init?.method} ${String(input)}`); // (1)
    return fetch(input, init);
  };
  const [status] = apiTools(SHOP_API, {
    baseUrl,
    fetch: traced,
    includeOperation: (operation) => operation.operationId === "status"
  });
  await status!.execute({}, context);
  return sent;
}

if (process.argv[1] === import.meta.filename) console.log(await main("http://127.0.0.1:8080/v1", {} as never));
