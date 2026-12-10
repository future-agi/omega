// An adapter over another Redis client carries every command and closes with the store. The store
// reads hashes as RESP2 flat arrays, so a client that answers HGETALL with a map reads as empty.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRedisRespClient, RedisMemoryStore, type RedisReply } from "@omega/memory";
import { startRedisStandIn } from "../../redis-stand-in.ts";
import { fromConnection, main, type RedisConnection } from "./connection-adapter.ts";

function connectionTo(port: number, reshape: (args: string[], reply: RedisReply) => unknown = (_, r) => r) {
  const resp = createRedisRespClient({ port });
  const sent: string[] = [];
  let quit = false;
  const connection: RedisConnection & { sent: string[]; quit(): Promise<unknown>; readonly closed: boolean } = {
    sent,
    get closed() {
      return quit;
    },
    sendCommand: async (args) => {
      sent.push(args[0]!);
      return reshape(args, await resp.send(...args)) as RedisReply;
    },
    quit: async () => {
      quit = true;
      await resp.close?.();
      return "OK";
    }
  };
  return connection;
}

test("every command goes through the connection, and closing the store quits it", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  const connection = connectionTo(server.port);
  const records = await main(connection);
  assert.deepEqual(records.map((record) => record.content), [
    "Certificates renew thirty days before they expire."
  ]);
  assert.deepEqual(connection.sent, ["HGETALL", "HSET", "HSET", "HGETALL"]);
  assert.equal(connection.closed, true);
});

test("a client that returns HGETALL as a map makes every read come back empty", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  const asMap = (args: string[], reply: RedisReply) => {
    if (args[0] !== "HGETALL" || !Array.isArray(reply)) return reply;
    const map: Record<string, RedisReply> = {};
    for (let i = 0; i + 1 < reply.length; i += 2) map[String(reply[i])] = reply[i + 1]!;
    return map;
  };
  const store = await RedisMemoryStore.open({ client: fromConnection(connectionTo(server.port, asMap)) });
  await store.put({ scope: "global", content: "Stored, but never read back.", tags: [], importance: 0.5 });
  assert.deepEqual(await store.list(), []);
  await store.close();
});
