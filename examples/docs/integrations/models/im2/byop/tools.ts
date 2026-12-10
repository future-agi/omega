// Tool calls in a custom adapter, on integrations/models/bring-your-own-provider: the in-house
// service's function-calling API mapped to Omega's tool schemas, tool calls and tool results.
import { messageToText, runAgent, tool, type JsonObject, type Message } from "@omega/core";
import { createOmegaModelProviderAdapter } from "@omega/model-provider-adapter";

/** The service's own wire: turns instead of messages, functions instead of tools. */
export interface ServiceCall { call_id: string; fn: string; args: JsonObject; state?: string }
export interface ServiceTurn { speaker: string; text: string; calls?: ServiceCall[]; call_id?: string }

const MODE = { auto: "auto", none: "off", required: "must" } as const;

function toTurn(message: Message): ServiceTurn {
  const text = messageToText(message);
  if (message.role === "assistant") {
    const calls = (message.toolCalls ?? []).map((call) => ({
      call_id: call.id,
      fn: call.name,
      args: call.arguments,
      ...(typeof call.providerMetadata === "string" ? { state: call.providerMetadata } : {}) // (1)
    }));
    return { speaker: "model", text, calls };
  }
  if (message.role === "tool") return { speaker: "function", call_id: message.toolCallId!, text }; // (2)
  return { speaker: message.role === "user" ? "user" : "system", text };
}

export function inHouseToolModel(baseUrl: string, apiKey: string) {
  return createOmegaModelProviderAdapter({
    id: "in-house:support-7b",
    async generate({ request }) {
      if (typeof request.toolChoice === "object") {
        throw new Error("The in-house service does not support named toolChoice.");
      }
      const response = await fetch(`${baseUrl}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: "support-7b",
          turns: request.messages.map(toTurn),
          functions: request.tools.map((t) => ({ fn: t.name, doc: t.description, params: t.inputSchema })), // (3)
          function_mode: MODE[request.toolChoice ?? "auto"] // (4)
        }),
        ...(request.signal ? { signal: request.signal } : {})
      });
      if (!response.ok) throw new Error(`in-house model failed: ${response.status}`);
      const body = (await response.json()) as { text: string; calls?: ServiceCall[] };
      return {
        content: body.text,
        toolCalls: (body.calls ?? []).map((call) => ({ // (5)
          id: call.call_id,
          name: call.fn,
          arguments: call.args,
          ...(call.state !== undefined ? { providerMetadata: call.state } : {})
        }))
      };
    }
  });
}

export const getOrder = tool({
  name: "get_order",
  description: "Look up one order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped", carrier: "DHL" })
});

export async function main(baseUrl = "https://llm.internal.example/v1") {
  const model = inHouseToolModel(baseUrl, process.env.IN_HOUSE_API_KEY ?? "");
  const result = await runAgent(
    { name: "Order desk", instructions: "Call get_order, then answer.", model: model.id, tools: [getOrder] },
    "Where is my order A-1042?",
    { providers: [model] }
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
