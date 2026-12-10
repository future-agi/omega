// Bring your own transport: any object with send(...args) and an optional close(). This one wraps
// the built-in RESP client to count what the store sends; `redis` is ignored when `client` is set.
import { RedisMemoryStore, createRedisRespClient, type RedisCommandClient } from "@omega/memory";

export async function main(port = 6379) {
  const resp = createRedisRespClient({ host: "127.0.0.1", port }); // (1)
  const sent: string[] = [];
  const client: RedisCommandClient = {
    send: (...args) => {
      sent.push(args[0] ?? ""); // (2)
      return resp.send(...args);
    },
    close: async () => resp.close?.()
  };
  const store = await RedisMemoryStore.open({ client, redis: { port: 1 } }); // (3)
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Staging restarts at 02:00 UTC." });
  const hits = await store.search({ text: "staging restart", scopes: ["global"] });
  await store.close();
  return { sent, hits };
}
