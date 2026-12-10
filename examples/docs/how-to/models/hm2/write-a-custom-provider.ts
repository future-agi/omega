// How-to "Write a custom provider": wrap a model service with its own JSON API as a provider, run
// an agent with a tool on it, and certify it with the conformance kit.
import {
  messageToText,
  runAgent,
  tool,
  type JsonObject,
  type Message,
  type ModelRequest,
  type ModelResponse
} from "@omega/core";
import {
  createOmegaModelProviderAdapter,
  runOmegaModelProviderConformanceKit
} from "@omega/model-provider-adapter";

function toTurn(message: Message) {
  const text = messageToText(message);
  if (message.role === "tool") {
    return { speaker: "function", call_id: message.toolCallId, text }; // (1)
  }
  const calls = (message.toolCalls ?? []).map((call) => ({
    call_id: call.id,
    fn: call.name,
    args: call.arguments
  }));
  return { speaker: message.role, text, calls }; // (2)
}

function toServiceRequest(request: ModelRequest) {
  return {
    model: "support-7b",
    turns: request.messages.map(toTurn),
    functions: request.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.inputSchema // (3)
    })),
    ...(request.maxOutputTokens !== undefined ? { max_new_tokens: request.maxOutputTokens } : {})
  };
}

interface ServiceReply {
  output: { text: string; calls?: { call_id: string; fn: string; args: JsonObject }[] };
  tokens: { prompt: number; generated: number };
}

function fromServiceReply(reply: ServiceReply): ModelResponse {
  return {
    content: reply.output.text,
    toolCalls: (reply.output.calls ?? []).map((call) => ({
      id: call.call_id, // (1)
      name: call.fn,
      arguments: call.args
    })),
    usage: { inputTokens: reply.tokens.prompt, outputTokens: reply.tokens.generated } // (2)
  };
}

export function inHouseModel(baseUrl: string, apiKey: string) {
  return createOmegaModelProviderAdapter({
    id: "in-house:support-7b", // (1)
    providerKind: "in-house-generate", // (2)
    providerModel: "support-7b",
    credentialRef: "IN_HOUSE_API_KEY",
    async generate({ request }) { // (3)
      const response = await fetch(`${baseUrl}/generate`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(toServiceRequest(request)),
        ...(request.signal ? { signal: request.signal } : {}) // (4)
      });
      if (!response.ok) throw new Error(`in-house model failed: ${response.status}`); // (5)
      return fromServiceReply((await response.json()) as ServiceReply);
    }
  });
}

const getOrder = tool({
  name: "get_order",
  description: "Look up one order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped", carrier: "DHL" })
});

export async function main(baseUrl = "https://llm.internal.example/v1", live = false) {
  const apiKey = process.env.IN_HOUSE_API_KEY ?? "";
  const model = inHouseModel(baseUrl, apiKey);
  const result = await runAgent(
    {
      name: "Order desk",
      instructions: "Call get_order, then answer.",
      model: model.id,
      tools: [getOrder]
    },
    "Where is order A-1042?",
    { providers: [model] } // (1)
  );
  const kit = await runOmegaModelProviderConformanceKit({
    provider: model,
    live, // (2)
    redactionSecrets: [apiKey] // (3)
  });
  console.log(`answer: ${result.content}`);
  console.log(`kit: ${kit.status}, ready: ${kit.ready}`);
  for (const gate of kit.report.gates) console.log(`  ${gate.id}: ${gate.status}`);
  return { result, kit };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], true);
