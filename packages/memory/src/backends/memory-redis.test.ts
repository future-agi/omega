import { describe, expect, it } from "vitest";

import { RedisMemoryStore } from "./memory-redis.js";
import type { RedisCommandClient, RedisReply } from "./memory-redis-client.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * Unit tests over the driver's wiring, against a recording fake — NOT the equivalence evidence,
 * for the reason the pgvector/Qdrant/Chroma twins state: a fake returns what this file imagines
 * Redis returns. The real claims are measured by `memory-redis.docker.test.ts` (the conformance
 * kit against a live redis:7), which skips honestly when no daemon answers. The protocol shapes
 * asserted here — HGETALL's flat [field, value, …] array, HMGET's null placeholders, HDEL's
 * removed-count integer — were each verified against the live daemon first.
 */

interface Call {
  readonly args: readonly string[];
}

function recordingClient(answers: Record<string, RedisReply> = {}): RedisCommandClient & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async send(...args: readonly string[]): Promise<RedisReply> {
      calls.push({ args });
      const joined = args.join(" ");
      for (const [needle, value] of Object.entries(answers)) {
        if (joined.startsWith(needle)) {
          return value;
        }
      }
      if (args[0] === "HGETALL" || args[0] === "HKEYS" || args[0] === "SMEMBERS") {
        return [];
      }
      if (args[0] === "HMGET") {
        return args.slice(2).map(() => null);
      }
      return 1;
    }
  };
}

const RECORD: MemoryRecord = {
  id: "mem_fixed_1",
  scope: "agent",
  agentId: "agent-a",
  content: "supplier scheduling note",
  tags: ["ops"],
  importance: 0.5,
  createdAt: "2026-08-07T00:00:00.000Z",
  updatedAt: "2026-08-07T00:00:00.000Z"
};

describe("RedisMemoryStore.putExact", () => {
  it("stores the record as ONE exact JSON string plus a seq row — never a parsed structure", async () => {
    const client = recordingClient();
    const store = await RedisMemoryStore.open({ client, keyPrefix: "tenant_a" });
    await store.putExact(RECORD);
    const hsets = client.calls.filter((call) => call.args[0] === "HSET");
    expect(hsets.map((call) => call.args[1])).toEqual(["tenant_a:records", "tenant_a:seq"]);
    expect(hsets[0]?.args[2]).toBe(RECORD.id);
    expect(hsets[0]?.args[3]).toBe(JSON.stringify(RECORD));
    expect(hsets[1]?.args.slice(2)).toEqual([RECORD.id, "1"]);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await RedisMemoryStore.open({ client });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqWrites = client.calls.filter((call) => call.args[0] === "HSET" && call.args[1] === "omega_memory:seq");
    expect(seqWrites.map((call) => call.args[3])).toEqual(["1", "1"]);
  });
});

describe("RedisMemoryStore.list", () => {
  it("sorts by learned seq — HGETALL order is hash-table noise", async () => {
    const later = { ...RECORD, id: "mem_later", content: "second" };
    const client = recordingClient({
      "HGETALL omega_memory:seq": [later.id, "2", RECORD.id, "1"],
      "HGETALL omega_memory:records": [later.id, JSON.stringify(later), RECORD.id, JSON.stringify(RECORD)]
    });
    const store = await RedisMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_fixed_1", "mem_later"]);
  });

  it("drops malformed record values without failing the load", async () => {
    const client = recordingClient({
      "HGETALL omega_memory:records": [RECORD.id, JSON.stringify(RECORD), "bad", "not json", "worse", '{"no":"id"}']
    });
    const store = await RedisMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual([RECORD.id]);
  });
});

describe("RedisMemoryStore.delete", () => {
  it("cleans the id out of records, seq, and EVERY registered embedder space", async () => {
    const client = recordingClient({
      "SMEMBERS omega_memory:spaces": ["forge-32", "other-embedder"],
      "HDEL omega_memory:records": 1
    });
    const store = await RedisMemoryStore.open({ client });
    expect(await store.delete(RECORD.id)).toBe(true);
    const hdels = client.calls.filter((call) => call.args[0] === "HDEL").map((call) => call.args[1]);
    expect(hdels).toEqual([
      "omega_memory:records",
      "omega_memory:seq",
      "omega_memory:vectors:forge-32",
      "omega_memory:vectors:other-embedder"
    ]);
  });

  it("reports false for an id that was not present", async () => {
    const client = recordingClient({ "HDEL omega_memory:records": 0 });
    const store = await RedisMemoryStore.open({ client });
    expect(await store.delete("missing")).toBe(false);
  });
});

describe("RedisMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await RedisMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the server", async () => {
    const client = recordingClient();
    const store = await RedisMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted ids down as the HMGET field list, in the embedder's own space", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({
      [`HMGET omega_memory:vectors:${embedder.id}`]: ["[0.12345678901234568,1]", null]
    });
    const store = await RedisMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    // Full float64 precision survives the hash value; the null placeholder is dropped, not scored.
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
    const hmget = client.calls.find((call) => call.args[0] === "HMGET");
    expect(hmget?.args).toEqual(["HMGET", `omega_memory:vectors:${embedder.id}`, "a", "b"]);
  });

  it("drops malformed vector values without failing the leg", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      [`HMGET omega_memory:vectors:${embedder.id}`]: ["[1,2]", "not json", '["strings"]']
    });
    const store = await RedisMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 2] }]);
  });
});

describe("RedisMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await RedisMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const client = recordingClient({
      "HGETALL omega_memory:records": [RECORD.id, JSON.stringify(RECORD)]
    });
    const store = await RedisMemoryStore.open({ client, embedder: degrading });
    expect(await store.indexVectors()).toBe(0);
    expect(client.calls.some((call) => call.args[0] === "HSET" && call.args[1]?.startsWith("omega_memory:vectors"))).toBe(false);
  });

  it("writes the exact float64 JSON string into its own space and registers the space", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "HGETALL omega_memory:records": [RECORD.id, JSON.stringify(RECORD)]
    });
    const store = await RedisMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(1);
    const write = client.calls.find((call) => call.args[0] === "HSET" && call.args[1] === `omega_memory:vectors:${embedder.id}`);
    expect(write?.args[2]).toBe(RECORD.id);
    const vector = JSON.parse(write?.args[3] ?? "null") as number[];
    expect(Array.isArray(vector) && vector.length === 8).toBe(true);
    const sadd = client.calls.find((call) => call.args[0] === "SADD");
    expect(sadd?.args).toEqual(["SADD", "omega_memory:spaces", embedder.id]);
  });

  it("skips records whose vector already exists in this space", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "HGETALL omega_memory:records": [RECORD.id, JSON.stringify(RECORD)],
      [`HKEYS omega_memory:vectors:${embedder.id}`]: [RECORD.id]
    });
    const store = await RedisMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(0);
  });
});

describe("RedisMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists, exact-only", async () => {
    const store = await RedisMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});
