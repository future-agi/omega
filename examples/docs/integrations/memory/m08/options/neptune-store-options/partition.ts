// Two tenants on one Neptune cluster, each in its own partition.
import { NeptuneMemoryStore, type NeptuneFetchClientOptions } from "@omega/memory";

export async function main(neptune: NeptuneFetchClientOptions) {
  const acme = await NeptuneMemoryStore.open({ neptune, partition: "acme" }); // (1)
  const globex = await NeptuneMemoryStore.open({
    neptune,
    partition: "globex",
    retrievalMode: "exact" // (2)
  });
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
