// The connection options reach the server: AUTH with the username and password before anything
// else, SELECT for the logical database, and the records land in that database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { RedisMemoryStore, createRedisRespClient } from "@omega/memory";
import { startRedisStandIn } from "../../redis-stand-in.ts";
import { main } from "./connection.ts";
import { liveSkip } from "../../../m07/live-server.ts";

test("username, password and database: AUTH and SELECT come first, data lands in database 2", async (t) => {
  const server = await startRedisStandIn({ username: "omega", password: "test-only-password" });
  t.after(() => server.close());
  t.after(() => delete process.env.REDIS_PASSWORD);
  process.env.REDIS_PASSWORD = "test-only-password";

  const records = await main(server.port);
  assert.deepEqual(records.map((record) => record.content), ["Deploys freeze on Fridays."]);
  assert.deepEqual(server.commands.slice(0, 2), [["AUTH", "omega", "test-only-password"], ["SELECT", "2"]]);
  assert.equal(server.databases.get(0), undefined, "nothing was written to database 0");
  assert.ok(server.databases.get(2)?.has("omega_memory:records"));
});

test("a wrong password fails the first command with the server's error", async (t) => {
  const server = await startRedisStandIn({ password: "right" });
  t.after(() => server.close());
  await assert.rejects(RedisMemoryStore.open({ redis: { port: server.port, password: "wrong" } }), /WRONGPASS/);
});

test("without a password no AUTH is sent", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  const store = await RedisMemoryStore.open({ redis: { port: server.port } });
  await store.close();
  assert.deepEqual(server.commands.map((command) => command[0]), ["HGETALL"]);
});

// Live: a Redis server with an ACL user `omega`, for example
//   docker run -d --name omega-redis-acl -p 6380:6379 redis:8-alpine \
//     redis-server --user omega on '>choose-a-password' '~*' '&*' '+@all'
//   OMEGA_TEST_REDIS_ACL_PORT=6380 OMEGA_TEST_REDIS_ACL_PASSWORD=choose-a-password \
//     node scripts/docs/run-snippets.mjs --only redis-store-options/connection
const ACL_SKIP = liveSkip("OMEGA_TEST_REDIS_ACL_PORT", "a Redis server with ACL user omega; its password in OMEGA_TEST_REDIS_ACL_PASSWORD");

test("live: a real server accepts the ACL user and the records land in database 2", { skip: ACL_SKIP }, async (t) => {
  const port = Number(process.env.OMEGA_TEST_REDIS_ACL_PORT);
  const password = process.env.OMEGA_TEST_REDIS_ACL_PASSWORD ?? "";
  const admin = createRedisRespClient({ port, username: "omega", password, database: 2 });
  const existing = await admin.send("EXISTS", "omega_memory:records");
  if (existing !== 0) await admin.close?.();
  assert.equal(existing, 0, "database 2 already holds omega_memory keys");
  t.after(async () => {
    delete process.env.REDIS_PASSWORD;
    await admin.send("DEL", "omega_memory:records", "omega_memory:seq");
    await admin.close?.();
  });
  process.env.REDIS_PASSWORD = password;
  const records = await main(port);
  assert.deepEqual(records.map((record) => record.content), ["Deploys freeze on Fridays."]);
  assert.equal(await admin.send("HLEN", "omega_memory:records"), 1, "the record is in database 2");
});

test("live: a wrong password fails open with WRONGPASS, and the process still exits", { skip: ACL_SKIP }, async () => {
  const port = Number(process.env.OMEGA_TEST_REDIS_ACL_PORT);
  // A child process, so a socket left open by a failed open() would show as a process that never exits.
  const code = `import { RedisMemoryStore } from "@omega/memory";
try { await RedisMemoryStore.open({ redis: { port: ${port}, username: "omega", password: "wrong-on-purpose" } }); console.log("opened"); }
catch (error) { console.log(error.message); }`;
  const preload = new URL("../../../../../_shared/preload.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--import", "tsx", "--import", preload, "--input-type=module", "-e", code], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  const exited = await new Promise<number | null | "hung">((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve("hung");
    }, 15_000);
    child.on("exit", (status) => {
      clearTimeout(timer);
      resolve(status);
    });
  });
  assert.match(out, /WRONGPASS/);
  assert.equal(exited, 0, "the process exits once open() has failed");
});
