// `maxBatch`: texts per predict call. Repeated and already-embedded texts are not sent again, and
// an empty text is never sent.
import { createVertexEmbedder } from "@omega/core";

export async function main() {
  const batches: string[][] = [];
  const embedder = createVertexEmbedder({
    project: "my-gcp-project",
    getToken: () => "token",
    maxBatch: 2, // (1)
    fetch: async (_url, init) => {
      const { instances } = JSON.parse(String(init?.body)) as { instances: { content: string }[] };
      batches.push(instances.map((instance) => instance.content));
      const predictions = instances.map(() => ({ embeddings: { values: new Array(768).fill(1) } }));
      return Response.json({ predictions });
    }
  });
  await embedder.embedMany!(["a", "b", "c", "a", "d", ""], "document"); // (2)
  await embedder.embedMany!(["b", "e"], "document"); // (3)
  return batches;
}

if (process.argv[1] === import.meta.filename) console.log(await main());
