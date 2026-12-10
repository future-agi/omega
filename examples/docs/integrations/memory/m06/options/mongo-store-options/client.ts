// Bring your own transport: any object with command(database, document) and an optional close().
// This one wraps the built-in client to log each command; `mongo` is ignored when `client` is set.
import { MongoDbMemoryStore, createMongoWireClient, type MongoCommandClient } from "@omega/memory";

export async function main(port = 27017) {
  const wire = createMongoWireClient({ host: "127.0.0.1", port }); // (1)
  const sent: string[] = [];
  const client: MongoCommandClient = {
    command: (database, command) => {
      sent.push(`${database}.${Object.keys(command)[0]}`); // (2)
      return wire.command(database, command);
    },
    close: async () => wire.close?.()
  };
  const store = await MongoDbMemoryStore.open({ client, mongo: { port: 1 } }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "The VPN rotates keys every 90 days." });
  const hits = await store.search({ text: "VPN keys", scopes: ["global"] });
  await store.close();
  return { sent, hits };
}
