// Reach a psql that is not on your PATH: `commandArgs` go before psql's own arguments, here to run
// psql inside a container with `docker exec`.
import { PgVectorMemoryStore } from "@omega/memory";

export async function main(command = "docker") {
  const store = await PgVectorMemoryStore.open({
    psql: {
      command, // (1)
      commandArgs: ["exec", "-i", "omega-pg", "psql", "-U", "postgres"] // (2)
    }
  });
  const records = await store.list();
  await store.close();
  return records;
}
