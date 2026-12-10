import { describe, expect, it } from "vitest";

import { decodeBsonDocument, encodeBsonDocument } from "./memory-mongodb-bson.js";
import { MongoDbMemoryStore } from "./memory-mongodb.js";
import { MongoFrameParser, encodeOpMsg, type MongoCommandClient } from "./memory-mongodb-client.js";
import type { BsonDocument } from "./memory-mongodb-bson.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import type { MemoryRecord } from "../types.js";

/**
 * Unit tests over the driver's wiring, against a recording fake — NOT the equivalence evidence,
 * for the reason the pgvector/Qdrant/Chroma/Redis twins state: a fake returns what this file
 * imagines mongod returns. The real claims are measured by `memory-mongodb.docker.test.ts` (the
 * conformance kit against a live, AUTH-ENABLED mongo:7 through the hand-rolled OP_MSG + SCRAM
 * client), which skips honestly when no daemon answers. What IS provable without a daemon and is
 * proved directly here: the BSON codec round-trips, and the frame parser reassembles an OP_MSG
 * reply split at EVERY byte boundary — the classic wire-client bug, per the RESP parser's rule.
 */

interface Call {
  readonly database: string;
  readonly command: Readonly<Record<string, unknown>>;
}

function emptyCursor(): BsonDocument {
  return { cursor: { firstBatch: [], id: 0n, ns: "db.c" }, ok: 1 };
}

/** Answers are matched on `<commandName> <collection>`; unmatched reads get an empty cursor and
 * unmatched writes an `{ ok: 1, n: 1 }`. */
function recordingClient(answers: Record<string, BsonDocument> = {}): MongoCommandClient & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async command(database, command): Promise<BsonDocument> {
      calls.push({ database, command });
      const name = Object.keys(command)[0] ?? "";
      const key = `${name} ${String(command[name as keyof typeof command])}`;
      const canned = answers[key];
      if (canned !== undefined) {
        return canned;
      }
      if (name === "find" || name === "getMore") {
        return emptyCursor();
      }
      return { ok: 1, n: 1 };
    }
  };
}

function batchOf(docs: BsonDocument[], id = 0n): BsonDocument {
  return { cursor: { firstBatch: docs, id, ns: "db.c" }, ok: 1 };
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

describe("BSON codec", () => {
  it("round-trips the command shapes the driver sends, byte-exactly on decode", () => {
    const doc = {
      find: "omega_memory_vectors",
      filter: { space: "forge-32", rid: { $in: ["a", "b"] } },
      batchSize: 1000,
      flag: true,
      nothing: null,
      big: 2n ** 40n,
      wide: 0.12345678901234568
    };
    const decoded = decodeBsonDocument(encodeBsonDocument(doc)).doc;
    expect(decoded).toEqual(doc);
  });

  it("keeps safe integers as int32 and non-integers as doubles", () => {
    const bytes = encodeBsonDocument({ small: 7, wide: 1.5 });
    expect(bytes[4]).toBe(0x10); // int32 element type for `small`
    const decoded = decodeBsonDocument(bytes).doc;
    expect(decoded.small).toBe(7);
    expect(decoded.wide).toBe(1.5);
  });

  it("decodes int64 as bigint ALWAYS — a cursor id must round-trip into getMore exactly", () => {
    const decoded = decodeBsonDocument(encodeBsonDocument({ id: 123n })).doc;
    expect(decoded.id).toBe(123n);
    expect(typeof decoded.id).toBe("bigint");
  });

  it("decodes binary payloads to bytes (the SCRAM leg) and rejects NUL field names", () => {
    const payload = Buffer.from("r=abc,s=salt,i=15000", "utf8");
    const decoded = decodeBsonDocument(encodeBsonDocument({ payload })).doc;
    expect(Buffer.from(decoded.payload as Uint8Array).toString("utf8")).toBe("r=abc,s=salt,i=15000");
    expect(() => encodeBsonDocument({ ["a\u0000b"]: 1 })).toThrow(/NUL/);
  });

  it("throws on an element type it does not carry instead of desynchronising the document", () => {
    const bytes = encodeBsonDocument({ a: 1 });
    bytes[4] = 0x13; // rewrite the int32 tag to decimal128
    expect(() => decodeBsonDocument(bytes)).toThrow(/unsupported element type 0x13/);
  });
});

describe("OP_MSG framing", () => {
  it("reassembles a reply split at EVERY byte boundary — the chunk-boundary proof", () => {
    const frame = encodeOpMsg(42, "admin", { ok: 1, cursor: { firstBatch: [{ record: "x".repeat(300) }], id: 0n, ns: "a.b" } });
    for (let split = 1; split < frame.length; split += 1) {
      const parser = new MongoFrameParser();
      expect(parser.push(frame.subarray(0, split))).toEqual([]);
      const replies = parser.push(frame.subarray(split));
      expect(replies.length).toBe(1);
      expect(replies[0]?.doc.ok).toBe(1);
    }
  });

  it("carries two pipelined frames out of one chunk, each to its own responseTo", () => {
    // Requests place the id at header offset 4; replies echo it at offset 8 — swap for the test.
    const swap = (frame: Buffer): Buffer => {
      const out = Buffer.from(frame);
      out.writeInt32LE(frame.readInt32LE(4), 8);
      return out;
    };
    const parser = new MongoFrameParser();
    const replies = parser.push(Buffer.concat([swap(encodeOpMsg(1, "admin", { ok: 1 })), swap(encodeOpMsg(2, "admin", { ok: 1 }))]));
    expect(replies.map((reply) => reply.responseTo)).toEqual([1, 2]);
  });

  it("refuses a non-OP_MSG frame loudly", () => {
    const frame = encodeOpMsg(1, "admin", { ok: 1 });
    frame.writeInt32LE(2012, 12); // OP_COMPRESSED, never negotiated
    expect(() => new MongoFrameParser().push(frame)).toThrow(/unexpected opCode 2012/);
  });
});

describe("MongoDbMemoryStore.putExact", () => {
  it("stores the record as ONE exact JSON string in a replacement upsert — never a parsed structure", async () => {
    const client = recordingClient();
    const store = await MongoDbMemoryStore.open({ client, collectionPrefix: "tenant_a", database: "tenant_db" });
    await store.putExact(RECORD);
    const update = client.calls.find((call) => call.command.update !== undefined);
    expect(update?.database).toBe("tenant_db");
    expect(update?.command.update).toBe("tenant_a_records");
    const statement = (update?.command.updates as Record<string, unknown>[])[0]!;
    expect(statement.q).toEqual({ _id: RECORD.id });
    expect(statement.u).toEqual({ _id: RECORD.id, record: JSON.stringify(RECORD), seq: 1 });
    expect(statement.upsert).toBe(true);
  });

  it("keeps a replaced record's seq, so replacement does not reorder the corpus", async () => {
    const client = recordingClient();
    const store = await MongoDbMemoryStore.open({ client });
    await store.putExact(RECORD);
    await store.putExact({ ...RECORD, content: "amended" });
    const seqs = client.calls
      .filter((call) => call.command.update === "omega_memory_records")
      .map((call) => ((call.command.updates as Record<string, unknown>[])[0]!.u as Record<string, unknown>).seq);
    expect(seqs).toEqual([1, 1]);
  });

  it("surfaces a writeErrors reply as a thrown error, never a silent success", async () => {
    const client = recordingClient({
      "update omega_memory_records": { ok: 1, n: 0, writeErrors: [{ index: 0, code: 11000, errmsg: "duplicate key" }] }
    });
    const store = await MongoDbMemoryStore.open({ client });
    await expect(store.putExact(RECORD)).rejects.toThrow(/duplicate key/);
  });
});

describe("MongoDbMemoryStore.list", () => {
  it("sorts by learned seq — natural collection order is storage noise", async () => {
    const later = { ...RECORD, id: "mem_later", content: "second" };
    const client = recordingClient({
      "find omega_memory_records": batchOf([
        { _id: later.id, record: JSON.stringify(later), seq: 2 },
        { _id: RECORD.id, record: JSON.stringify(RECORD), seq: 1 }
      ])
    });
    const store = await MongoDbMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_fixed_1", "mem_later"]);
  });

  it("follows getMore until the cursor is exhausted — the corpus is paged, never assumed to fit", async () => {
    const later = { ...RECORD, id: "mem_later", content: "second" };
    const client = recordingClient({
      "find omega_memory_records": batchOf([{ _id: RECORD.id, record: JSON.stringify(RECORD), seq: 1 }], 77n),
      "getMore 77": { cursor: { nextBatch: [{ _id: later.id, record: JSON.stringify(later), seq: 2 }], id: 0n, ns: "db.c" }, ok: 1 }
    });
    const store = await MongoDbMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual(["mem_fixed_1", "mem_later"]);
    const getMore = client.calls.find((call) => call.command.getMore !== undefined);
    expect(getMore?.command.getMore).toBe(77n);
  });

  it("drops malformed record values without failing the load", async () => {
    const client = recordingClient({
      "find omega_memory_records": batchOf([
        { _id: RECORD.id, record: JSON.stringify(RECORD), seq: 1 },
        { _id: "bad", record: "not json", seq: 2 },
        { _id: "worse", record: '{"no":"id"}', seq: 3 },
        { _id: "shapeless", seq: 4 }
      ])
    });
    const store = await MongoDbMemoryStore.open({ client });
    expect((await store.list()).map((record) => record.id)).toEqual([RECORD.id]);
  });
});

describe("MongoDbMemoryStore.delete", () => {
  it("cleans the id out of records AND every embedder space with one rid-filtered delete", async () => {
    const client = recordingClient({ "delete omega_memory_records": { ok: 1, n: 1 } });
    const store = await MongoDbMemoryStore.open({ client });
    expect(await store.delete(RECORD.id)).toBe(true);
    const deletes = client.calls.filter((call) => call.command.delete !== undefined);
    expect(deletes.map((call) => call.command.delete)).toEqual(["omega_memory_records", "omega_memory_vectors"]);
    const vectorStatement = (deletes[1]?.command.deletes as Record<string, unknown>[])[0]!;
    expect(vectorStatement.q).toEqual({ rid: RECORD.id }); // no space filter: EVERY space at once
    expect(vectorStatement.limit).toBe(0);
  });

  it("reports false for an id that was not present", async () => {
    const client = recordingClient({ "delete omega_memory_records": { ok: 1, n: 0 } });
    const store = await MongoDbMemoryStore.open({ client });
    expect(await store.delete("missing")).toBe(false);
  });
});

describe("MongoDbMemoryStore.vectorSearch", () => {
  it("declines rather than throwing when no embedder is installed", async () => {
    const store = await MongoDbMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.vectorSearch({ text: "x", recordIds: ["a"], scopes: ["agent"] })).toBeUndefined();
  });

  it("declines on an empty admitted set without touching the server", async () => {
    const client = recordingClient();
    const store = await MongoDbMemoryStore.open({ client, embedder: createForgeEmbedder(16) });
    const before = client.calls.length;
    expect(await store.vectorSearch({ text: "x", recordIds: [], scopes: ["agent"] })).toBeUndefined();
    expect(client.calls.length).toBe(before);
  });

  it("pushes the admitted ids down as a $in list in the embedder's own space", async () => {
    const embedder = createForgeEmbedder(16);
    const client = recordingClient({
      "find omega_memory_vectors": batchOf([{ space: embedder.id!, rid: "a", vector: "[0.12345678901234568,1]" }])
    });
    const store = await MongoDbMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "hello", recordIds: ["a", "b"], scopes: ["agent"] });
    // Full float64 precision survives the string field; the absent row is dropped, not scored.
    expect(response?.matches).toEqual([{ id: "a", vector: [0.12345678901234568, 1] }]);
    const find = client.calls.find((call) => call.command.find === "omega_memory_vectors");
    expect(find?.command.filter).toEqual({ space: embedder.id, rid: { $in: ["a", "b"] } });
  });

  it("drops malformed vector values without failing the leg", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "find omega_memory_vectors": batchOf([
        { space: embedder.id!, rid: "a", vector: "[1,2]" },
        { space: embedder.id!, rid: "b", vector: "not json" },
        { space: embedder.id!, rid: "c", vector: '["strings"]' }
      ])
    });
    const store = await MongoDbMemoryStore.open({ client, embedder });
    const response = await store.vectorSearch({ text: "q", recordIds: ["a", "b", "c"], scopes: ["agent"] });
    expect(response?.matches).toEqual([{ id: "a", vector: [1, 2] }]);
  });
});

describe("MongoDbMemoryStore.indexVectors", () => {
  it("is a no-op without an embedder", async () => {
    const store = await MongoDbMemoryStore.open({ client: recordingClient(), embedder: null });
    expect(await store.indexVectors()).toBe(0);
  });

  it("refuses to persist a degraded vector", async () => {
    const degrading = {
      id: "degrading",
      embed: () => [0.1, 0.2],
      embedMany: (texts: readonly string[]) => texts.map(() => ({ vector: [0.1, 0.2], degraded: true }))
    };
    const client = recordingClient({
      "find omega_memory_records": batchOf([{ _id: RECORD.id, record: JSON.stringify(RECORD), seq: 1 }])
    });
    const store = await MongoDbMemoryStore.open({ client, embedder: degrading });
    expect(await store.indexVectors()).toBe(0);
    expect(client.calls.some((call) => call.command.update === "omega_memory_vectors")).toBe(false);
  });

  it("upserts the exact float64 JSON string keyed on {space, rid}", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "find omega_memory_records": batchOf([{ _id: RECORD.id, record: JSON.stringify(RECORD), seq: 1 }])
    });
    const store = await MongoDbMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(1);
    const write = client.calls.find((call) => call.command.update === "omega_memory_vectors");
    const statement = (write?.command.updates as Record<string, unknown>[])[0]!;
    expect(statement.q).toEqual({ space: embedder.id, rid: RECORD.id });
    expect(statement.upsert).toBe(true);
    const vector = JSON.parse((statement.u as Record<string, string>).vector) as number[];
    expect(Array.isArray(vector) && vector.length === 8).toBe(true);
  });

  it("skips records whose vector already exists in this space", async () => {
    const embedder = createForgeEmbedder(8);
    const client = recordingClient({
      "find omega_memory_records": batchOf([{ _id: RECORD.id, record: JSON.stringify(RECORD), seq: 1 }]),
      "find omega_memory_vectors": batchOf([{ rid: RECORD.id }])
    });
    const store = await MongoDbMemoryStore.open({ client, embedder });
    expect(await store.indexVectors()).toBe(0);
  });
});

describe("MongoDbMemoryStore capabilities", () => {
  it("advertises a vector backend whose surface actually exists, exact-only", async () => {
    const store = await MongoDbMemoryStore.open({ client: recordingClient() });
    const described = store.describe();
    expect(described.capabilities.backend).toBe("vector");
    expect(described.capabilities.vectorSearch).toBe(true);
    expect(typeof store.vectorSearch).toBe("function");
    expect(described.retrievalMode).toBe("exact");
  });
});
