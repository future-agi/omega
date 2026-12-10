// The smallest complete MemoryStore: four methods plus putExact, records kept as exact JSON text,
// ranked by the shared law. Replace the Map with a table in your database.
import {
  createMemoryRecord,
  memoryAdministratorRecord,
  memoryCallerList,
  memoryCallerMayDeleteId,
  memoryCallerQuery,
  memoryCallerRecord,
  searchMemoryRecords,
  type MemoryDeleteOptions,
  type MemoryListOptions,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScope,
  type MemorySearchResult,
  type MemoryStore
} from "@omega/memory";

export class JsonRowsMemoryStore implements MemoryStore {
  private readonly rows = new Map<string, string>(); // (1)

  async put(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> {
    return this.putExact(createMemoryRecord(memoryCallerRecord(input))); // (2)
  }

  async putExact(given: MemoryRecord): Promise<MemoryRecord> {
    const record = memoryAdministratorRecord(given, "putExact");
    this.rows.set(record.id, JSON.stringify(record)); // (3)
    return record;
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    const load = () => this.records().filter((record) => scope === undefined || record.scope === scope);
    return memoryCallerList(options, load, undefined, scope);
  }

  async delete(id: string, options?: MemoryDeleteOptions): Promise<boolean> {
    if (!(await memoryCallerMayDeleteId(id, options, async () => this.records()))) return false;
    return this.rows.delete(id);
  }

  async search(query: MemoryQuery): Promise<MemorySearchResult[]> {
    return searchMemoryRecords(this.records(), memoryCallerQuery(query)); // (4)
  }

  private records(): MemoryRecord[] {
    return [...this.rows.values()].map((row) => JSON.parse(row) as MemoryRecord);
  }
}

export async function main() {
  const store = new JsonRowsMemoryStore();
  const note = { scope: "user" as const, tags: [], importance: 0.6 };
  await store.put({ ...note, ownerId: "ana", content: "Ana wants invoices sent by email." });
  await store.put({ ...note, ownerId: "ben", content: "Ben wants invoices sent by post." });

  const query = { text: "How are invoices sent?", scopes: ["user" as const], ownerId: "ana" };
  const hits = await store.search(query);
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`); // (5)
  return hits;
}

if (process.argv[1] === import.meta.filename) await main();
