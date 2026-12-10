// Two tenants sharing one deployed index, each under its own datapoint prefix.
import {
  VertexVectorSearchMemoryStore,
  type VertexVectorSearchStoreOptions as IndexOptions
} from "@omega/core";

export async function main(index: IndexOptions) {
  const open = (datapointPrefix: string) =>
    VertexVectorSearchMemoryStore.open({ ...index, datapointPrefix }); // (1)
  const acme = await open("acme");
  const globex = await open("globex");
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });
  const seen = {
    acme: (await acme.list()).map((record) => record.content),
    globex: (await globex.list()).map((record) => record.content)
  };
  await acme.close();
  await globex.close();
  return seen;
}
