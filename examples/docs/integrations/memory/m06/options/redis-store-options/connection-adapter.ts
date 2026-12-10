// TLS-only managed Redis, a cluster, or any server the built-in client cannot reach, through a
// Redis client you already run: one that sends a command given as an array of strings.
import { RedisMemoryStore, type RedisCommandClient, type RedisReply } from "@omega/memory";

export interface RedisConnection {
  sendCommand(args: string[]): Promise<RedisReply>;
  quit(): Promise<unknown>;
}

export function fromConnection(redis: RedisConnection): RedisCommandClient {
  return {
    send: (...args) => redis.sendCommand([...args]), // (1)
    close: async () => {
      await redis.quit(); // (2)
    }
  };
}

export async function main(redis: RedisConnection) {
  const store = await RedisMemoryStore.open({ client: fromConnection(redis) }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Certificates renew thirty days before they expire." });
  const records = await store.list();
  await store.close();
  return records;
}
