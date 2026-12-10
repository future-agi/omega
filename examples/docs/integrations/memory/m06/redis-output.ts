// The command behind the Redis page's output block. CI has no Redis server, so this runs redis.ts
// against the stand-in RESP server (redis-stand-in.ts) on a loopback port, through the store's real
// RESP client, and prints what the example prints. The live test in redis.test.ts runs the same
// example against a real server and checks these same lines. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./redis.ts";
import { startRedisStandIn } from "./redis-stand-in.ts";

export async function main() {
  const server = await startRedisStandIn();
  try {
    return await example({ redis: { host: "127.0.0.1", port: server.port } });
  } finally {
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
