// The stores page's four calls on real servers: the same main() the keyless test runs on
// InMemoryMemoryStore, run on a RedisMemoryStore and a MongoDbMemoryStore, each against a server in a
// Docker container this file starts and removes. Every store must answer exactly as the in-memory one.
//
//   OMEGA_DOCS_DOCKER=1 node --import tsx --test examples/docs/memory/stores/store-interface.docker.test.ts
//
// The containers are named <prefix>-redis-<pid> and <prefix>-mongo-<pid>, where the prefix is
// OMEGA_DOCS_DOCKER_PREFIX (default omega-docs), and listen on free loopback ports.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { InMemoryMemoryStore, MongoDbMemoryStore, RedisMemoryStore } from "@omega/memory";
import { main } from "./store-interface.ts";

const wanted = process.env.OMEGA_DOCS_DOCKER === "1";
const dockerUp = wanted && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
const skip = !wanted ? "set OMEGA_DOCS_DOCKER=1 to start Redis and MongoDB in Docker" : !dockerUp ? "no Docker daemon" : undefined;
const prefix = process.env.OMEGA_DOCS_DOCKER_PREFIX ?? "omega-docs";
const started: string[] = [];

function docker(args: readonly string[]) {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout: 180_000 });
  return { code: result.status, out: (result.stdout ?? "").trim(), err: result.stderr ?? "" };
}

/** Start one container on a free loopback port and return that port. */
function startService(service: string, image: string, containerPort: number, args: readonly string[] = []): number {
  const name = `${prefix}-${service}-${process.pid}`;
  const run = docker(["run", "-d", "--rm", "--name", name, "-m", "512m", "-p", `127.0.0.1::${containerPort}`, image, ...args]);
  assert.equal(run.code, 0, run.err);
  started.push(name);
  return Number(docker(["port", name, `${containerPort}/tcp`]).out.split("\n")[0]!.split(":").at(-1));
}

async function retry<T>(open: () => Promise<T>, seconds = 60): Promise<T> {
  const until = Date.now() + seconds * 1000;
  for (;;) {
    try {
      return await open();
    } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

after(() => {
  for (const name of started) docker(["rm", "-f", "-v", name]); // -v: the images declare volumes, and a forced remove keeps them
});

test("Redis and MongoDB stores answer the four calls exactly as InMemoryMemoryStore does", { skip }, async () => {
  const expected = await main(new InMemoryMemoryStore());
  const redisPort = startService("redis", "redis:7-alpine", 6379);
  const mongoPort = startService("mongo", "mongo:8", 27017);

  const redis = await retry(() => RedisMemoryStore.open({ keyPrefix: `docs_${process.pid}`, redis: { host: "127.0.0.1", port: redisPort } }));
  const mongo = await retry(() => MongoDbMemoryStore.open({ database: "omega_docs", collectionPrefix: `docs_${process.pid}`, mongo: { host: "127.0.0.1", port: mongoPort } }));
  try {
    for (const [label, store] of [["RedisMemoryStore (redis:7-alpine)", redis], ["MongoDbMemoryStore (mongo:8)", mongo]] as const) {
      const actual = await main(store);
      process.stdout.write(`${label}: ${JSON.stringify(actual)}\n`);
      assert.deepEqual(actual, expected, label);
    }
  } finally {
    await redis.close?.();
    await mongo.close?.();
  }
});
