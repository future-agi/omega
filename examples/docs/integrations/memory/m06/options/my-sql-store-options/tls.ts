// Encrypt the connection for any server that is not on your machine, Azure Database for MySQL included. `true` trusts the platform's
// certificate authorities; an object can set `ca` or `servername`. Use `rejectUnauthorized: false` only for a local test container.
import { MySqlMemoryStore } from "@omega/memory";

export async function main(host = "myserver.mysql.database.azure.com", port = 3306) {
  const password = process.env.MYSQL_PASSWORD;
  const opening = MySqlMemoryStore.open({
    mysql: {
      host,
      port,
      user: "omega",
      ...(password !== undefined ? { password } : {}),
      database: "omega",
      tls: true // (1)
    }
  });
  const connected = async (store: MySqlMemoryStore) => (await store.close(), "connected");
  return opening.then(connected, (error: Error) => error.message);
}
