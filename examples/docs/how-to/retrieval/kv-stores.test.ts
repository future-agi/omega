// Durable key-value stores with no key and no network: a counting embedder stands in for an embedding
// model, and a small in-test Redis client stands in for a server.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RedisCommandClient } from "@omega/core";
import { cachedEmbedder, indexParents, main, openStores, type CountingEmbedder } from "./kv-stores.js";

function countingEmbedder(): CountingEmbedder {
  let calls = 0;
  return {
    id: "counting",
    dimensions: 2,
    callCount: () => calls,
    embed: async (text) => [text.length, 1],
    embedBatch: async (texts) => { calls += 1; return texts.map((text) => [text.length, 1]); },
    embedMany: async (texts) => { calls += 1; return texts.map((text) => ({ vector: [text.length, 1] })); },
  };
}

/** MGET, MSET, SET, EVAL (the ttl batch: keys, then the ttl, then one value per key), DEL and SCAN over a map; enough for RedisByteStore. */
function fakeRedis(): RedisCommandClient & { data: Map<string, string> } {
  const data = new Map<string, string>();
  const run = (args: readonly string[]): unknown => {
    const [name, ...rest] = args;
    switch (name) {
      case "EVAL": {
        const count = Number(rest[1]);
        rest.slice(2, 2 + count).forEach((key, i) => data.set(key, rest[3 + count + i]!));
        return count;
      }
      case "SET": data.set(rest[0]!, rest[1]!); return "OK";
      case "MSET": for (let i = 0; i < rest.length; i += 2) data.set(rest[i]!, rest[i + 1]!); return "OK";
      case "MGET": return rest.map((key) => data.get(key) ?? null);
      case "DEL": return rest.filter((key) => data.delete(key)).length;
      case "SCAN": {
        const prefix = rest[2]!.slice(0, -1).replaceAll(/\\(.)/g, "$1");
        return ["0", [...data.keys()].filter((key) => key.startsWith(prefix))];
      }
      default: throw new Error("Unexpected fake command");
    }
  };
  return { data, command: async (args) => run(args) };
}

async function withRoot(work: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "omega-kv-docs-"));
  try { await work(root); } finally { await rm(root, { recursive: true, force: true }); }
}

async function example() {
  let result: Awaited<ReturnType<typeof main>> | undefined;
  await withRoot(async (root) => { result = await main(root, countingEmbedder(), fakeRedis()); });
  return result!;
}

if (process.argv.includes("--example")) {
  await example();
} else {
const { test } = await import("node:test");

test("the example prints what a restart did not have to redo", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await example();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "first run: 1 embedder call(s); after a restart: 0",
    "parent after a restart: Refunds take 14 days. Cancel from Billing.",
    "redis keys: note:1",
  ]);
  assert.deepEqual(result.keys, ["note:1"]);
});

test("a second store on the same directory sees cached vectors, so the embedder is not called again", async () => {
  await withRoot(async (root) => {
    const embedder = countingEmbedder();
    const first = await cachedEmbedder(embedder, root).embedBatch(["alpha"], "document");
    const again = await cachedEmbedder(embedder, root).embedBatch(["alpha"], "document");
    assert.deepEqual(again, first);
    assert.equal(embedder.callCount(), 1);
  });
});

test("parent documents are kept in the file store under their own namespace", async () => {
  await withRoot(async (root) => {
    const [id] = await indexParents(countingEmbedder(), root, [{ pageContent: "One. Two", metadata: {} }]);
    const [kept] = await openStores(root).parents.mget([id!]);
    assert.equal(kept?.pageContent, "One. Two");
    assert.deepEqual(await openStores(root).vectors.mget(["missing"]), [undefined]);
  });
});
}
