// The table under "Choose an embedder": builds each built-in embedder with placeholder settings and
// prints the id and vector length it would give a store. Building one makes no request, so this
// runs with no key and no network.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/embeddings/embedders-table.ts
import {
  createAzureOpenAIEmbedder,
  createBedrockEmbedder,
  createCohereEmbedder,
  createGeminiEmbedder,
  createCloudflareEmbedder,
  createNomicEmbedder,
  createOpenAIEmbedder,
  createVertexEmbedder,
  createVoyageEmbedder,
  createWatsonxEmbedder
} from "@omega/core";

export function main() {
  const placeholder = "placeholder-key";
  const embedders = [
    ["createOpenAIEmbedder (Ollama, all-minilm)", createOpenAIEmbedder({ baseUrl: "http://localhost:11434/v1", model: "all-minilm" })],
    ["createOpenAIEmbedder (Ollama, nomic-embed-text)", createOpenAIEmbedder({ baseUrl: "http://localhost:11434/v1", model: "nomic-embed-text" })],
    ["createOpenAIEmbedder (OpenAI)", createOpenAIEmbedder({ apiKey: placeholder })],
    ["createGeminiEmbedder", createGeminiEmbedder({ apiKey: placeholder })],
    ["createVertexEmbedder", createVertexEmbedder({ project: "my-gcp-project", getToken: () => "token" })],
    ["createAzureOpenAIEmbedder", createAzureOpenAIEmbedder({ endpoint: "https://my-resource.openai.azure.com", deployment: "my-embeddings", apiKey: placeholder })],
    ["createCohereEmbedder", createCohereEmbedder({ apiKey: placeholder })],
    ["createBedrockEmbedder", createBedrockEmbedder({ region: "us-east-1", apiKey: placeholder })],
    ["createVoyageEmbedder", createVoyageEmbedder({ apiKey: placeholder })],
    ["createNomicEmbedder", createNomicEmbedder({ apiKey: placeholder })],
    ["createWatsonxEmbedder", createWatsonxEmbedder({ apiKey: placeholder, projectId: "my-project" })],
    ["createCloudflareEmbedder", createCloudflareEmbedder({ apiToken: placeholder, accountId: "my-account" })]
  ] as const;
  const rows = embedders.map(([name, embedder]) => ({ name, id: embedder.id, dimensions: embedder.dimensions }));
  for (const row of rows) console.log(`${row.name}\n  id ${row.id}, ${row.dimensions} numbers`);
  return rows;
}

if (process.argv[1] === import.meta.filename) main();
