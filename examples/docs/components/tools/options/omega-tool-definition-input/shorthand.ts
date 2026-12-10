// OmegaToolDefinitionInput.inputSchema: the shorthand tool() expands into JSON Schema.
import { jsonObjectSchema, tool } from "@omega/core";

const noop = () => ({ ok: true });

export function main() {
  const flat = tool({
    name: "create_ticket",
    description: "Open a support ticket.",
    inputSchema: { title: "string", priority: "integer", urgent: "boolean" }, // (1)
    execute: noop
  });
  const nested = tool({
    name: "ship_order",
    description: "Ship an order to an address.",
    inputSchema: {
      orderId: "string",
      address: { street: "string", city: "string" }, // (2)
      skus: ["string"], // (3)
      speed: { type: "string", enum: ["standard", "express"] } // (4)
    },
    execute: noop
  });
  const keyword = tool({
    name: "add_to_cart",
    description: "Add items to a cart.",
    inputSchema: { cartId: "string", items: ["string"] }, // (5)
    execute: noop
  });
  const fixed = tool({
    name: "add_to_cart",
    description: "Add items to a cart.",
    inputSchema: jsonObjectSchema({ cartId: "string", items: ["string"] }), // (6)
    execute: noop
  });
  const none = tool({ name: "ping", description: "Check the service.", execute: noop }); // (7)
  const wrapped = tool({
    name: "add_to_cart",
    description: "Add items to a cart.",
    inputSchema: { $params: { cartId: "string", items: ["string"] } }, // (8)
    execute: noop
  });

  return {
    flat: flat.inputSchema,
    nested: nested.inputSchema,
    keyword: keyword.inputSchema,
    fixed: fixed.inputSchema,
    none: none.inputSchema,
    wrapped: wrapped.inputSchema
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(main(), null, 2));
