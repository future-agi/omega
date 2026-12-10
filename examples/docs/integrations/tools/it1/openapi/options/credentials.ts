// OmegaApiToolsOptions: `credentials` binds a secret to each security scheme of the document;
// `env` is where an `env` binding is read from.
import { apiTools, type OmegaApiToolsOptions, type ToolExecutionContext } from "@omega/core";
import { SHOP_API } from "../shop-api.ts";

export async function main(baseUrl: string, context: ToolExecutionContext) {
  const call = async (options: OmegaApiToolsOptions) => {
    const tools = apiTools(SHOP_API, { baseUrl, ...options });
    const getOrder = tools.find((tool) => tool.name === "getOrder")!;
    return Promise.resolve(getOrder.execute({ path: { id: "A-1" } }, context)).then(
      (reply) => String((reply as { status: number }).status),
      (error: Error) => error.message
    );
  };
  return {
    fromEnv: await call({
      credentials: { bearerAuth: { env: "SHOP_API_TOKEN" } }, // (1)
      env: { SHOP_API_TOKEN: "sk-from-env" } // (2)
    }),
    literal: await call({ credentials: { bearerAuth: "sk-literal" } }), // (3)
    ownPrefix: await call({
      credentials: { bearerAuth: { value: "sk-1", prefix: "Token" } } // (4)
    }),
    missing: await call({ env: {} }) // (5)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main("http://127.0.0.1:8080/v1", {} as ToolExecutionContext));
