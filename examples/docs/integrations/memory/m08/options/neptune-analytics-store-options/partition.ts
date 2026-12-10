// Two tenants on one Neptune Analytics graph, each in its own partition.
import {
  NeptuneAnalyticsMemoryStore,
  type NeptuneAnalyticsFetchClientOptions as GraphOptions
} from "@omega/memory";

export async function main(neptuneAnalytics: GraphOptions) {
  const open = (partition: string) =>
    NeptuneAnalyticsMemoryStore.open({ neptuneAnalytics, partition });
  const acme = await open("acme"); // (1)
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
