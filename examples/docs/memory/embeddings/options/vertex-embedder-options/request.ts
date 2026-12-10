// `project`, `location`, `model`, `apiVersion`, `getToken` and `fetch`: where and how the embedder
// sends its requests. Here `fetch` records them and answers with one small vector per text.
import { createVertexEmbedder } from "@omega/core";

export async function main() {
  const seen: { url: string; authorization: string | null }[] = [];
  const recordingFetch: typeof fetch = async (input, init) => {
    const authorization = new Headers(init?.headers).get("authorization");
    seen.push({ url: String(input), authorization });
    const { instances } = JSON.parse(String(init?.body)) as { instances: unknown[] };
    const predictions = instances.map(() => ({ embeddings: { values: [1, 0] } }));
    return Response.json({ predictions });
  };
  let tokens = 0;
  const embedder = createVertexEmbedder({
    project: "my-gcp-project",
    location: "europe-west4", // (1)
    model: "text-multilingual-embedding-002", // (2)
    apiVersion: "v1",
    getToken: () => `token-${++tokens}`, // (3)
    fetch: recordingFetch // (4)
  });
  await embedder.embed("first text");
  await embedder.embed("second text");
  return { seen, id: embedder.id };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
