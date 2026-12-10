// Two tenants in one Pinecone index, each in its own pair of namespaces.
import { PineconeMemoryStore, type PineconeFetchClientOptions } from "@omega/memory";

export async function main(pinecone: PineconeFetchClientOptions) {
  const acme = await PineconeMemoryStore.open({ pinecone, namespacePrefix: "acme_memory" }); // (1)
  const globex = await PineconeMemoryStore.open({ pinecone, namespacePrefix: "globex_memory" });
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
