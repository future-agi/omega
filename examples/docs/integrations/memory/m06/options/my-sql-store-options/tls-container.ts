// A local `mysql:8` container presents a certificate that no authority you trust has signed. Accept
// it for a local test container only: the check that stops an impostor is off.
import { MySqlMemoryStore } from "@omega/memory";

export async function main(port = 3306) {
  const password = process.env.MYSQL_PASSWORD;
  const store = await MySqlMemoryStore.open({
    mysql: {
      host: "127.0.0.1",
      port,
      ...(password !== undefined ? { password } : {}),
      database: "omega",
      tls: { rejectUnauthorized: false } // (1)
    }
  });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Staging data is reset every night." });
  const records = await store.list();
  await store.close();
  return records.map((record) => record.content);
}
