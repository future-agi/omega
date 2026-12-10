// Two tenants on one Qdrant server, each in its own pair of collections.
import { QdrantMemoryStore, type QdrantFetchClientOptions } from "@omega/memory";

export async function main(qdrant: QdrantFetchClientOptions) {
  const open = (collectionPrefix: string) =>
    QdrantMemoryStore.open({ qdrant, collectionPrefix }); // (1)
  const acme = await open("acme_memory");
  const globex = await open("globex_memory");
  const fact = (content: string) =>
    ({ scope: "global" as const, content, tags: [], importance: 0.5 });
  await acme.put(fact("Acme's fiscal year starts in April."));
  await globex.put(fact("Globex's fiscal year starts in July."));

  const seen = {
    acme: (await acme.list()).map((record) => record.content), // (2)
    globex: (await globex.list()).map((record) => record.content)
  };
  await acme.close();
  await globex.close();
  return seen;
}
