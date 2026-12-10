// Bring your own transport: any object with query(sql) that returns the result set, and an
// optional close(). This one wraps the built-in client to log each statement.
import { MySqlMemoryStore, createMySqlClient, type MySqlQueryClient } from "@omega/memory";

export async function main(port = 3306) {
  const wire = createMySqlClient({ host: "127.0.0.1", port, database: "omega" }); // (1)
  const sent: string[] = [];
  const client: MySqlQueryClient = {
    query: (sql) => {
      sent.push(sql.split(" ").slice(0, 2).join(" ")); // (2)
      return wire.query(sql);
    },
    close: async () => wire.close?.()
  };
  const store = await MySqlMemoryStore.open({ client, mysql: { port: 1 } }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Invoices are issued on the first business day." });
  await store.close();
  return sent;
}
