// The Redis example against a stand-in RESP server: the real driver and the real RESP client run
// unchanged. Records land as exact JSON strings in one hash, positions in another, and a store
// opened later reads both back; stored vectors survive the restart too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RedisMemoryStore, createRedisRespClient } from "@omega/memory";
import { conceptEmbedder } from "./concept-embedder.ts";
import { main } from "./redis.ts";
import { startRedisStandIn } from "./redis-stand-in.ts";
import { main as output } from "./redis-output.ts";
import { liveSkip, printedBy } from "../m07/live-server.ts";

const PRINTED = ["7.50 Refunds above 500 EUR need approval."];

test("the example stores two records and recalls the refund rule", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  const log = t.mock.method(console, "log", () => {});
  const hits = await main({ redis: { host: "127.0.0.1", port: server.port } });

  assert.equal(hits[0]?.record.content, "Refunds above 500 EUR need approval.");
  assert.equal(log.mock.calls.length, hits.length);
  const keys = server.databases.get(0)!;
  assert.deepEqual([...keys.keys()].sort(), ["omega_memory:records", "omega_memory:seq"]);
  const records = keys.get("omega_memory:records") as Map<string, string>;
  assert.equal(records.get(hits[0]!.record.id), JSON.stringify(hits[0]!.record), "stored as its exact JSON text");
  assert.deepEqual([...(keys.get("omega_memory:seq") as Map<string, string>).values()], ["1", "2"]);
});

test("a store opened later learns the insertion order and keeps it", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  t.mock.method(console, "log", () => {});
  await main({ redis: { port: server.port } });
  const reopened = await RedisMemoryStore.open({ redis: { port: server.port } });
  assert.deepEqual((await reopened.list()).map((record) => record.content), [
    "Refunds above 500 EUR need approval.",
    "Support replies within one business day."
  ]);
  const next = await reopened.put({ scope: "global", content: "third", tags: [], importance: 0.5 });
  const seq = server.databases.get(0)!.get("omega_memory:seq") as Map<string, string>;
  assert.equal(seq.get(next.id), "3", "a new record takes the next position");
  await reopened.close();
});

test("stored vectors survive a restart: the second process embeds only the query", async (t) => {
  const server = await startRedisStandIn();
  t.after(() => server.close());
  let documents = 0;
  const counting = {
    id: conceptEmbedder.id!,
    embed: (text: string, kind?: "document" | "query") => {
      if (kind === "document") documents += 1;
      return conceptEmbedder.embed(text, kind);
    }
  };
  const first = await RedisMemoryStore.open({ redis: { port: server.port }, embedder: counting });
  await first.put({ scope: "global", content: "Invoices above 50,000 USD need a second signature.", tags: [], importance: 0.5 });
  assert.equal(await first.indexVectors(), 1);
  await first.close();

  documents = 0;
  const second = await RedisMemoryStore.open({ redis: { port: server.port }, embedder: counting });
  assert.equal(await second.indexVectors(), 0, "nothing to re-embed");
  const hits = await second.search({ text: "who must sign the big bills", scopes: ["global"] });
  assert.equal(hits[0]?.score.toFixed(2), "121.10");
  assert.equal(documents, 0, "no record was embedded again");
  await second.close();
});

test("the output script prints the ranked hit", async (t) => {
  const { lines } = await printedBy(t, () => output());
  assert.deepEqual(lines, PRINTED);
});

// Live: docker run -d --name omega-redis -p 6379:6379 redis:7-alpine
//       OMEGA_TEST_REDIS_PORT=6379 node scripts/docs/run-snippets.mjs --only integrations/memory/m06/redis
test(
  "live: against a real Redis server the example prints the lines the page shows",
  { skip: liveSkip("OMEGA_TEST_REDIS_PORT", "docker run -p 6379:6379 redis:7-alpine") },
  async (t) => {
    const redis = { host: process.env.OMEGA_TEST_REDIS_HOST ?? "127.0.0.1", port: Number(process.env.OMEGA_TEST_REDIS_PORT) };
    const admin = createRedisRespClient(redis);
    const keys = ["omega_memory:records", "omega_memory:seq"];
    const existing = await admin.send("EXISTS", ...keys);
    if (existing !== 0) await admin.close?.();
    assert.equal(existing, 0, "omega_memory keys already exist in database 0; use an empty server");
    t.after(async () => {
      await admin.send("DEL", ...keys);
      await admin.close?.();
    });
    const { lines, result: hits } = await printedBy(t, () => main({ redis }));
    assert.deepEqual(lines, PRINTED);
    assert.equal(await admin.send("HLEN", "omega_memory:records"), 2);
    assert.equal(await admin.send("HGET", "omega_memory:records", hits[0]!.record.id), JSON.stringify(hits[0]!.record));
  }
);
