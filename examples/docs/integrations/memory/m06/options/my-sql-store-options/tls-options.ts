// A server whose certificate comes from your own authority, reached by an address its certificate
// does not name: trust that authority with `ca`, and check the certificate's name with `servername`.
import { readFileSync } from "node:fs";
import { MySqlMemoryStore } from "@omega/memory";

export async function main(host = "10.0.4.12", port = 3306, caFile = "/path/to/company-ca.pem") {
  const password = process.env.MYSQL_PASSWORD;
  const opening = MySqlMemoryStore.open({
    mysql: {
      host,
      port,
      user: "omega",
      ...(password !== undefined ? { password } : {}),
      database: "omega",
      tls: {
        ca: readFileSync(caFile, "utf8"), // (1)
        servername: "mysql.internal" // (2)
      }
    }
  });
  const connected = async (store: MySqlMemoryStore) => (await store.close(), "connected");
  return opening.then(connected, (error: Error) => error.message);
}
