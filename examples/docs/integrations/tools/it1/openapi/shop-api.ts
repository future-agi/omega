// The OpenAPI document the OpenAPI page's examples import: a small shop API with a bearer token.
import type { JsonObject } from "@omega/core";

const orderId = { name: "id", in: "path", required: true, schema: { type: "string" } };

export const SHOP_API: JsonObject = {
  openapi: "3.1.0",
  info: { title: "Shop API", version: "1.0.0" },
  servers: [
    { url: "https://shop.example.com/{version}", variables: { version: { default: "v1" } } }
  ],
  components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
  security: [{ bearerAuth: [] }],
  paths: {
    "/orders/{id}": {
      get: { operationId: "getOrder", summary: "Look up one order", parameters: [orderId] },
      delete: { operationId: "cancelOrder", summary: "Cancel an order", parameters: [orderId] }
    },
    "/orders": {
      get: {
        operationId: "listOrders",
        summary: "List orders, newest first",
        tags: ["orders"],
        "x-omega-pagination": { itemsJsonPath: "items" },
        parameters: [
          { name: "cursor", in: "query", schema: { type: "string" } },
          { name: "x-request-id", in: "header", schema: { type: "string" } }
        ]
      },
      post: {
        operationId: "createOrder",
        summary: "Create an order",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { sku: { type: "string" }, qty: { type: "integer" } },
                required: ["sku", "qty"]
              }
            }
          }
        }
      }
    },
    "/orders/{id}/label": {
      get: { operationId: "getLabel", summary: "The label as a PNG", parameters: [orderId] }
    },
    "/reports/daily": {
      get: { operationId: "dailyReport", summary: "Today's report", "x-omega-risk": "medium" }
    },
    "/status": { get: { operationId: "status", summary: "Service status", security: [] } }
  }
};

export async function main() {
  return Object.keys(SHOP_API.paths as JsonObject);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
