import { AnthropicMessageBatches, AnthropicMessagesProvider, type ModelRequest } from "@omega/core";

export async function main(pollMs = 30_000) {
  const claude = new AnthropicMessagesProvider({
    id: "claude-batch",
    model: "claude-sonnet-4-6",
    authMode: "apiKey",
    token: () => process.env.ANTHROPIC_API_KEY ?? ""
  });
  const batches = new AnthropicMessageBatches(claude);
  const agent = { id: "summarizer", name: "Summarizer", instructions: "Summarize in one line.", model: claude.id };
  const request = (text: string): ModelRequest => ({
    agent,
    messages: [{ role: "user", content: text }],
    modalities: ["text"],
    tools: []
  });
  const sent = [
    { customId: "doc-1", request: request("Tides follow the moon.") },
    { customId: "doc-2", request: request("Plants make sugar from light.") }
  ];
  let batch = await batches.create(sent);
  while (batch.processingStatus !== "ended") {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    batch = await batches.get(batch.id);
  }
  const answers: Record<string, unknown> = {};
  for await (const { customId, result } of batches.results(batch.id, { requests: sent })) {
    if (result.type === "succeeded") answers[customId] = result.response.content;
  }
  return answers;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
