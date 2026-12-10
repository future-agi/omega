// The "Minimal example" check on integrations/models/ollama. It starts a server on 127.0.0.1 that
// speaks Ollama's native /api/chat in place of Ollama, runs ollama.ts against it over real HTTP, and
// prints what the server received. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as task } from "./ollama.ts";
import { startOllamaServer, type OllamaTurn, type ReceivedRequest } from "./ollama-server.ts";

export const ANSWER = "Order A-1001 has shipped and should arrive on 2026-09-26.";

/** The model's two turns: think, call the tool, then answer. */
export const TURNS: readonly OllamaTurn[] = [
  {
    chunks: [
      { content: "", thinking: "I should look the order up." },
      { content: "", tool_calls: [{ function: { name: "get_order_status", arguments: { orderId: "A-1001" } } }] }
    ],
    promptEvalCount: 310,
    evalCount: 24
  },
  { chunks: [{ content: "Order A-1001 has shipped" }, { content: " and should arrive on 2026-09-26." }], promptEvalCount: 352, evalCount: 17 }
];

function describe(request: ReceivedRequest): string[] {
  const body = request.body;
  const messages = (body.messages as { role: string; tool_name?: string }[]).map((message) =>
    message.tool_name !== undefined ? `${message.role} (${message.tool_name})` : message.role);
  const tools = (body.tools as { function: { name: string } }[] | undefined)?.map((tool) => tool.function.name).join(", ") ?? "none";
  return [
    `  model ${String(body.model)}, stream ${String(body.stream)}, options ${JSON.stringify(body.options)}, authorization ${request.authorization ?? "none"}`,
    `  tools ${tools}; messages: ${messages.join(", ")}`
  ];
}

/** Run the task against the stand-in server; return the result and what the server received. */
export async function runChecked() {
  const server = await startOllamaServer(TURNS);
  try {
    const result = await task(server.baseUrl);
    return { result, requests: server.requests };
  } finally {
    await server.close();
  }
}

export async function main() {
  const { result, requests } = await runChecked();
  requests.forEach((request, index) => {
    console.log(`request ${index + 1}: ${request.method} ${request.path}`);
    for (const line of describe(request)) console.log(line);
  });
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
