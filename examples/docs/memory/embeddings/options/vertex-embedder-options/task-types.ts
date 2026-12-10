// `taskTypes`: the task_type sent for each retrieval side, or none at all.
import { createVertexEmbedder, type VertexEmbedderOptions } from "@omega/core";

export async function main() {
  const sent: Record<string, (string | undefined)[]> = {};
  const embedderFor = (label: string, taskTypes?: VertexEmbedderOptions["taskTypes"]) =>
    createVertexEmbedder({
      project: "my-gcp-project",
      getToken: () => "token",
      ...(taskTypes !== undefined ? { taskTypes } : {}),
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { instances: { task_type?: string }[] };
        (sent[label] ??= []).push(body.instances[0]!.task_type);
        const predictions = body.instances.map(() => ({ embeddings: { values: [1] } }));
        return Response.json({ predictions });
      }
    });

  const ids: Record<string, string | undefined> = {};
  for (const [label, taskTypes] of [
    ["default", undefined], // (1)
    ["custom", { document: "SEMANTIC_SIMILARITY", query: "SEMANTIC_SIMILARITY" }],
    ["off", false as const] // (2)
  ] as const) {
    const embedder = embedderFor(label, taskTypes);
    await embedder.embed("a stored fact", "document");
    await embedder.embed("a question", "query");
    await embedder.embed("no side given"); // (3)
    ids[label] = embedder.id;
  }
  return { sent, ids };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
