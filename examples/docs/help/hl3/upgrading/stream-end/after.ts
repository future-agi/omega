import { createProviderFromModel, runAgent } from "@omega/core";

/** A recorded Groq answer: the text, then the end Groq sends (a finish_reason, then [DONE]). */
export function recordedReply(answer: string): string {
  const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
  return chunk({ id: "c", choices: [{ index: 0, delta: { role: "assistant", content: answer } }] }) +
    chunk({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
    "data: [DONE]\n\n";
}

export async function main(answer: string) {
  const saved = globalThis.fetch;
  globalThis.fetch = (async () => new Response(recordedReply(answer), { headers: { "content-type": "text/event-stream" } })) as typeof fetch;
  try {
    const provider = createProviderFromModel("groq:llama-3.3-70b-versatile", { apiKey: "test-key" });
    const result = await runAgent({ name: "desk", instructions: "Answer in one line.", model: provider.id }, "Where is order A-1042?", { providers: [provider] });
    return result.content;
  } finally {
    globalThis.fetch = saved;
  }
}
