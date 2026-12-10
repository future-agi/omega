// OmegaApiToolsOptions: `pagination` makes one call of a read operation fetch several pages.
import { apiTools, type OpenApiPaginationImportPolicy, type ToolExecutionContext } from "@omega/core";
import { SHOP_API } from "../shop-api.ts";

export async function main(baseUrl: string, context: ToolExecutionContext) {
  const listOrders = (pagination?: OpenApiPaginationImportPolicy) =>
    apiTools(SHOP_API, {
      baseUrl,
      credentials: { bearerAuth: "sk-demo" },
      ...(pagination ? { pagination } : {})
    }).find((tool) => tool.name === "listOrders")!;

  const byCursor = await listOrders({
    linkHeaderRel: false, // (1)
    nextCursorJsonPath: "nextCursor", // (2)
    cursorQueryParam: "cursor",
    itemsJsonPath: "items" // (3)
  }).execute({}, context);

  const byLink = await listOrders((operation) =>
    operation.method === "GET" ? { maxPages: 2, itemsJsonPath: "items" } : undefined // (4)
  ).execute({}, context);

  const byUrl = await listOrders({ linkHeaderRel: false, nextUrlJsonPath: "links.next" }) // (5)
    .execute({}, context);

  const fromDocument = await listOrders().execute({}, context); // (6)
  const off = await listOrders({ enabled: false }).execute({}, context); // (7)
  const noNextPage = await listOrders({
    linkHeaderRel: false,
    nextCursorJsonPath: "nextCursor" // (8)
  }).execute({}, context);

  return { byCursor, byLink, byUrl, fromDocument, off, noNextPage };
}

if (process.argv[1] === import.meta.filename) console.log(await main("http://127.0.0.1:8080/v1", {} as ToolExecutionContext));
