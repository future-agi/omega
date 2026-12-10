import { StructuredResponsesProvider } from "@omega/core";

export async function main(fetchImpl?: typeof fetch) {
  const provider = new StructuredResponsesProvider({
    id: "openai:gpt-5.4-mini",
    model: "gpt-5.4-mini",
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY ?? "",
    ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
    include: ["message.output_text.logprobs", "file_search_call.results"],
    hostedTools: { fileSearch: { vectorStoreIds: ["vs_your_store"] } }
  });
  const response = await provider.generate({
    agent: { id: "docs", name: "Docs", instructions: "Answer from the files.", model: provider.id },
    messages: [{ role: "user", content: "How do I rotate a key?" }],
    tools: [],
    modalities: ["text"]
  });
  const tokens = response.logprobs ?? []; // (1)
  const results = response.metadata?.fileSearchResults ?? []; // (2)
  return { text: response.content, tokens, results };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
