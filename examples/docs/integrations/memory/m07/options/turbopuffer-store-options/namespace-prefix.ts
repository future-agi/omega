// Two tenants in one Turbopuffer organization, each in its own namespaces.
import { TurbopufferMemoryStore, type TurbopufferFetchClientOptions } from "@omega/memory";

export async function main(turbopuffer: TurbopufferFetchClientOptions) {
  const open = (namespacePrefix: string) =>
    TurbopufferMemoryStore.open({ turbopuffer, namespacePrefix }); // (1)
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

  const refused = await open("acme memory").then(
    () => "opened",
    (error: Error) => error.message
  ); // (3)
  return { seen, refused };
}
