// A keyless stand-in for the upgrade pair in this directory: its first reply calls lookup_order,
// and its second answers from the tool's result.
import type { ModelProvider, ModelRequest } from "@omega/core";

export function orderModel(): ModelProvider & { readonly requests: number[] } {
  const requests: number[] = [];
  return {
    id: "order-model",
    supports: ["text"],
    requests,
    async generate(request: ModelRequest) {
      requests.push(requests.length + 1);
      const toolReply = request.messages.filter((message) => message.role === "tool").at(-1);
      if (toolReply === undefined) {
        return {
          content: "",
          toolCalls: [{ id: "c1", name: "lookup_order", arguments: { id: "A-42" } }]
        };
      }
      const order = JSON.parse(String(toolReply.content)) as { id: string; status: string };
      return { content: `Order ${order.id} has ${order.status}.` };
    }
  };
}
