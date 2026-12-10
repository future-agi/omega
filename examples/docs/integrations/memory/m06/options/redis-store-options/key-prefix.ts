// Two tenants on one Redis server, each under its own key prefix.
import { RedisMemoryStore, type RedisStoreOptions } from "@omega/memory";

export async function main(connection: RedisStoreOptions["redis"] = { port: 6379 }) {
  const open = (keyPrefix: string) => RedisMemoryStore.open({ redis: connection, keyPrefix });
  const acme = await open("acme"); // (1)
  const globex = await open("globex");
  const fact = { scope: "global" as const, tags: [], importance: 0.5 };
  await acme.put({ ...fact, content: "Acme's fiscal year starts in April." });
  await globex.put({ ...fact, content: "Globex's fiscal year starts in July." });

  const seen = {
    acme: (await acme.list()).map((record) => record.content), // (2)
    globex: (await globex.list()).map((record) => record.content)
  };
  await acme.close();
  await globex.close();
  return seen;
}
