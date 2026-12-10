// How long a request may take, and which fetch sends it: here, a per-request deadline of 30 seconds
// and a fetch that goes through your proxy.
import { chatCompletionsModel, runAgent } from "@omega/core";

export async function main(fetchThroughProxy: typeof fetch, timeoutMs = 30_000) {
  const gateway = chatCompletionsModel({
    id: "gateway",
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen2.5-7b-instruct",
    timeoutMs, // (1)
    fetch: fetchThroughProxy // (2)
  });
  return runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: gateway.id },
    "What is the capital of Portugal?",
    { providers: [gateway] }
  );
}

if (process.argv[1] === import.meta.filename) await main(fetch);
