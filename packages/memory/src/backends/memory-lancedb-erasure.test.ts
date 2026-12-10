import { describe, expect, it } from "vitest";
import { LanceDbMemoryStore, type LanceDbConnection, type LanceDbTable } from "./memory-lancedb.js";
import { verifiablyDeleteMemory } from "../memory-deletion.js";

/** A minimal in-memory Lance: rows by table, and an `optimize` that records its options. */
function fakeLance(withOptimize: boolean) {
  const tables = new Map<string, Record<string, unknown>[]>();
  const optimized: { table: string; options: Record<string, unknown> | undefined }[] = [];
  const open = (name: string): LanceDbTable => {
    const rows = () => tables.get(name) ?? [];
    let predicate: ((row: Record<string, unknown>) => boolean) | undefined;
    const idOf = (p: string) => /id = '(.*)'$/.exec(p)?.[1];
    const table: LanceDbTable = {
      query() {
        const q = {
          where(p: string) {
            const id = idOf(p);
            predicate = id === undefined ? () => true : (row) => row["id"] === id;
            return q;
          },
          async toArray() {
            return rows().filter(predicate ?? (() => true));
          }
        };
        predicate = undefined;
        return q;
      },
      async delete(p: string) {
        const id = idOf(p);
        tables.set(name, rows().filter((row) => row["id"] !== id));
      },
      mergeInsert(on: string) {
        const builder = {
          whenMatchedUpdateAll: () => builder,
          whenNotMatchedInsertAll: () => builder,
          async execute(incoming: readonly Record<string, unknown>[]) {
            const current = rows();
            for (const row of incoming) {
              const at = current.findIndex((r) => r[on] === row[on]);
              if (at >= 0) current[at] = row;
              else current.push(row);
            }
            tables.set(name, current);
          }
        };
        return builder;
      },
      ...(withOptimize
        ? {
            async optimize(options?: Record<string, unknown>) {
              optimized.push({ table: name, options });
            }
          }
        : {})
    };
    return table;
  };
  const connection: LanceDbConnection = {
    async tableNames() {
      return [...tables.keys()];
    },
    async openTable(name) {
      return open(name);
    },
    async createTable(name, rows) {
      tables.set(name, [...rows]);
      return open(name);
    }
  };
  return { connection, optimized, tables };
}

const put = (store: LanceDbMemoryStore, content: string) =>
  store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags: [], importance: 0.5 });

describe("LanceDbMemoryStore erasure compacts the table files", () => {
  it("compacts and prunes every older version on both tables after a delete", async () => {
    const fake = fakeLance(true);
    const store = await LanceDbMemoryStore.open("memory://x", { connection: fake.connection, embedder: null });
    const record = await put(store, "to be erased");
    await put(store, "to stay");
    expect(fake.optimized).toEqual([]);
    const before = Date.now();
    const receipt = await verifiablyDeleteMemory(store, record.id);
    // Physical cleanup succeeds, but this adapter exposes no audit-redaction capability.
    expect(receipt.verified).toBe(false);
    expect(receipt.auditContentResidual).toBe(true);
    expect(receipt.physicalResidual).toBe(false);
    const records = fake.optimized.filter((call) => call.table === "omega_memory_records");
    expect(records).toHaveLength(1);
    expect(records[0]?.options?.["deleteUnverified"]).toBe(false);
    expect((records[0]?.options?.["cleanupOlderThan"] as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect((await store.list()).map((r) => r.content)).toEqual(["to stay"]);
  });

  it("compacts the vectors table too, with the same options (embeddings are derived personal data)", async () => {
    const fake = fakeLance(true);
    const store = await LanceDbMemoryStore.open("memory://x", { connection: fake.connection, embedder: null });
    const record = await put(store, "to be erased");
    await fake.connection.createTable("omega_memory_vectors", [{ id: record.id, key: "s|" + record.id, space: "s", exact: "[1]" }]);
    await store.delete(record.id);
    const vectors = fake.optimized.filter((call) => call.table === "omega_memory_vectors");
    expect(vectors).toHaveLength(1);
    expect(vectors[0]?.options?.["deleteUnverified"]).toBe(false);
    expect(fake.tables.get("omega_memory_vectors")).toEqual([]);
  });

  it("a delete of an unknown id in an existing table does not compact", async () => {
    const fake = fakeLance(true);
    const store = await LanceDbMemoryStore.open("memory://x", { connection: fake.connection, embedder: null });
    await put(store, "stays");
    expect(await store.delete("unknown")).toBe(false);
    expect(fake.optimized).toEqual([]);
  });

  it("never compacts while a put is in flight, and loses no acknowledged put", async () => {
    const fake = fakeLance(true);
    const store = await LanceDbMemoryStore.open("memory://x", { connection: fake.connection, embedder: null });
    const victim = await put(store, "victim");
    let inFlight = 0;
    let overlap = 0;
    const open = fake.connection.openTable.bind(fake.connection);
    fake.connection.openTable = async (name) => {
      const table = await open(name);
      const merge = table.mergeInsert.bind(table);
      table.mergeInsert = (on: string) => {
        const builder = merge(on);
        const execute = builder.execute.bind(builder);
        builder.execute = async (rows) => {
          inFlight += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          await execute(rows);
          inFlight -= 1;
        };
        return builder;
      };
      const optimize = table.optimize?.bind(table);
      if (optimize !== undefined) {
        table.optimize = async (options) => {
          overlap += inFlight;
          await optimize(options);
        };
      }
      return table;
    };
    const puts = Array.from({ length: 6 }, (_, i) => put(store, `new ${i}`));
    const results = await Promise.all([store.delete(victim.id), ...puts]);
    expect(results[0]).toBe(true);
    expect(overlap).toBe(0);
    const listed = (await store.list()).map((r) => r.content).sort();
    expect(listed).toEqual(["new 0", "new 1", "new 2", "new 3", "new 4", "new 5"]);
  });

  it("does not compact when nothing was deleted from a missing table, and reports no residue", async () => {
    const fake = fakeLance(true);
    const store = await LanceDbMemoryStore.open("memory://x", { connection: fake.connection, embedder: null });
    expect(await store.delete("nope")).toBe(false);
    expect(fake.optimized).toEqual([]);
    expect(store.physicalErasureResidual()).toBe(false);
  });

  it("a table that cannot compact leaves the receipt UNverified and says why", async () => {
    const fake = fakeLance(false);
    const store = await LanceDbMemoryStore.open("memory://x", { connection: fake.connection, embedder: null });
    const record = await put(store, "to be erased");
    const receipt = await verifiablyDeleteMemory(store, record.id);
    expect(receipt.deleted).toBe(true);
    expect(receipt.physicalResidual).toBe(true);
    expect(receipt.verified).toBe(false);
  });

  it("surfaces a failing compaction instead of reporting a verified erasure", async () => {
    const fake = fakeLance(true);
    const store = await LanceDbMemoryStore.open("memory://x", { connection: fake.connection, embedder: null });
    const record = await put(store, "to be erased");
    const table = await fake.connection.openTable("omega_memory_records");
    table.optimize = async () => {
      throw new Error("disk full");
    };
    const original = fake.connection.openTable.bind(fake.connection);
    fake.connection.openTable = async (name) => (name === "omega_memory_records" ? table : original(name));
    await expect(verifiablyDeleteMemory(store, record.id)).rejects.toThrow(/disk full/);
  });
});
