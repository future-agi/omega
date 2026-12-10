// `onFallback` and `dimensions`: what happens when a predict call fails. The embedder never throws;
// it answers with a token-hash vector of `dimensions` numbers, marked degraded, and tells you.
import { createVertexEmbedder } from "@omega/core";

export async function main() {
  const reasons: string[] = [];
  let up = false;
  const embedder = createVertexEmbedder({
    project: "my-gcp-project",
    getToken: () => "token",
    dimensions: 8, // (1)
    onFallback: (reason) => reasons.push(reason), // (2)
    fetch: async (_url, init) => {
      if (!up) return new Response("quota exceeded", { status: 429 });
      const { instances } = JSON.parse(String(init?.body)) as { instances: unknown[] };
      const predictions = instances.map(() => ({ embeddings: { values: [1, 0, 0, 0, 0, 0, 0, 0] } }));
      return Response.json({ predictions });
    }
  });

  const [during] = await embedder.embedMany!(["refund policy"], "document"); // (3)
  up = true;
  const [after] = await embedder.embedMany!(["refund policy"], "document"); // (4)
  return { reasons, during, after };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
