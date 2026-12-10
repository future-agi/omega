// The "Check that it works" command of the Use a local model how-to. It starts a Chat Completions
// server on 127.0.0.1 in place of Ollama, runs use-a-local-model.ts against it over real HTTP, and
// prints what the server received. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../_shared/models.ts";
import { vendorReply } from "@omega/core/testing";
import { startChatServer, type ReceivedRequest } from "./chat-server.ts";
import { main as task } from "./use-a-local-model.ts";

export const ANSWER = "Order A-1001 has shipped and should arrive on 2026-09-26.";
export const LOCAL_MODEL = "qwen2.5:3b";

/** The local model's two turns, in the Chat Completions wire format: call the tool, then answer. */
export const REPLIES = [
  vendorReply(MODELS.google, {
    id: "01",
    toolCalls: [{ id: "call_1", name: "get_order_status", arguments: { orderId: "A-1001" } }]
  }),
  vendorReply(MODELS.google, { id: "02", text: ANSWER })
];

function describe(request: ReceivedRequest): string {
  const messages = Array.isArray(request.body.messages) ? (request.body.messages as { role: string }[]) : [];
  const tools = Array.isArray(request.body.tools)
    ? (request.body.tools as { function: { name: string } }[]).map((t) => t.function.name).join(", ")
    : "none";
  return (
    `  model ${String(request.body.model)}, stream ${String(request.body.stream)}, ` +
    `authorization ${request.authorization ?? "none"}, tools ${tools}\n` +
    `  messages: ${messages.map((m) => m.role).join(", ")}`
  );
}

/** Run the task against the stand-in server; return the result and what the server received. */
export async function runChecked() {
  const server = await startChatServer(REPLIES);
  try {
    const result = await task(server.baseUrl, LOCAL_MODEL);
    return { result, requests: server.requests };
  } finally {
    await server.close();
  }
}

export async function main() {
  const { result, requests } = await runChecked();
  requests.forEach((request, index) => {
    console.log(`request ${index + 1}: ${request.method} ${request.path}`);
    console.log(describe(request));
  });
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
