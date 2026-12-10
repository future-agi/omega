// OmegaApiToolsOptions: `includeOperation` picks the operations that become tools;
// `classifyOperation` sets an operation's risk, approval policy and data classes.
import { apiTools } from "@omega/core";
import { SHOP_API } from "../shop-api.ts";

export function main() {
  const tools = apiTools(SHOP_API, {
    includeOperation: (operation) => operation.method !== "DELETE", // (1)
    classifyOperation: (operation) =>
      operation.operationId === "createOrder" // (2)
        ? {
            risk: "high",
            approval: { mode: "always", reason: "Orders cost money." },
            dataClasses: ["orders"]
          }
        : undefined // (3)
  });
  for (const tool of tools) {
    const { risk, approval, dataClasses } = tool.annotations ?? {};
    const row = [tool.name.padEnd(11), risk?.padEnd(6), approval?.mode.padEnd(7), dataClasses];
    console.log(row.join(" "));
  }
  return tools;
}

if (process.argv[1] === import.meta.filename) main();
