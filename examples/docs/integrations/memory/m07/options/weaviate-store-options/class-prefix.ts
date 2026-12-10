// Two tenants on one Weaviate server, each in its own pair of classes.
import { WeaviateMemoryStore, type WeaviateFetchClientOptions } from "@omega/memory";

export async function main(weaviate: WeaviateFetchClientOptions) {
  const open = (classPrefix: string) => WeaviateMemoryStore.open({ weaviate, classPrefix }); // (1)
  const acme = await open("acme");
  const globex = await open("Globex");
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

  const refused = await open("acme-memory").then(
    () => "opened",
    (error: Error) => error.message
  ); // (3)
  return { seen, refused };
}
