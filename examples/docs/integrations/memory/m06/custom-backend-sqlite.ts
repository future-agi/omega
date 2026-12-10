// A complete backend over node:sqlite with every retrieval leg and answer-time selection. It stores
// records and vectors; the exported helpers do the admission and the ranking, so its scores match
// the built-in stores.
import { DatabaseSync } from "node:sqlite";
import {
  admittedMemoryRecords,
  createMemoryGraphRecall,
  createMemoryLexicalRecall,
  createMemoryRecord,
  embedTextsBatched,
  MemoryGistCache,
  memoryAdministratorRecord,
  memoryCallerList,
  memoryCallerMayDeleteId,
  memoryCallerQuery,
  memoryCallerRecord,
  memoryRecordEmbeddingText,
  memoryVectorSearchRequest,
  resolveMemoryGraphSearchOptions,
  resolveMemoryLexicalSearchOptions,
  resolveMemoryRetrievalPlan,
  resolveMemoryVectorSearchOptions,
  searchAdmittedMemory,
  type MemoryDeleteOptions,
  type MemoryEmbedder,
  type MemoryGraphRecall,
  type MemoryLexicalRecall,
  type MemoryListOptions,
  type MemoryQuery,
  type MemoryRecord,
  type MemoryScope,
  type MemorySelector,
  type MemoryStore,
  type MemoryVectorSearchRequest,
  type MemoryVectorSource
} from "@omega/memory";

export interface NotesStoreOptions {
  readonly embedder?: MemoryEmbedder;
  readonly embeddingWeight?: number;
  readonly graph?: boolean;
  readonly lexical?: boolean;
  readonly selector?: MemorySelector;
}

export class NotesSqliteStore implements MemoryStore, MemoryVectorSource {
  readonly id = "notes-sqlite";
  private readonly graphRecall: MemoryGraphRecall | undefined;
  private readonly lexicalRecall: MemoryLexicalRecall | undefined;
  private readonly gistCache = new MemoryGistCache();

  constructor(readonly db: DatabaseSync, private readonly options: NotesStoreOptions = {}) {
    db.exec(`CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, seq INTEGER, json TEXT);
      CREATE TABLE IF NOT EXISTS vectors
        (space TEXT, id TEXT, vec TEXT, PRIMARY KEY (space, id));`);
    this.graphRecall = options.graph === true ? createMemoryGraphRecall() : undefined; // (1)
    this.lexicalRecall = options.lexical === true ? createMemoryLexicalRecall() : undefined;
  }

  async put(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">): Promise<MemoryRecord> {
    return this.putExact(createMemoryRecord(memoryCallerRecord(input)));
  }

  async putExact(given: MemoryRecord): Promise<MemoryRecord> {
    const record = memoryAdministratorRecord(given, "putExact");
    this.db
      .prepare(`INSERT INTO notes (id, seq, json)
        VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM notes), ?)
        ON CONFLICT(id) DO UPDATE SET json = excluded.json`)
      .run(record.id, JSON.stringify(record)); // (2)
    return record;
  }

  async list(scope?: MemoryScope, options?: MemoryListOptions): Promise<MemoryRecord[]> {
    const load = () => this.db.prepare("SELECT json FROM notes ORDER BY seq").all()
      .map((row) => JSON.parse(String(row.json)) as MemoryRecord)
      .filter((record) => scope === undefined || record.scope === scope);
    return memoryCallerList(options, load, undefined, scope);
  }

  async delete(id: string, options?: MemoryDeleteOptions): Promise<boolean> {
    if (!(await memoryCallerMayDeleteId(id, options, () => this.list()))) return false;
    this.db.prepare("DELETE FROM vectors WHERE id = ?").run(id);
    return Number(this.db.prepare("DELETE FROM notes WHERE id = ?").run(id).changes) > 0;
  }

  async search(given: MemoryQuery) {
    const query = memoryCallerQuery(given), records = await this.list();
    const admitted = admittedMemoryRecords(records, query); // (3)
    const weight = this.options.embeddingWeight;
    const embedding = await resolveMemoryVectorSearchOptions(this, query, admitted, weight); // (4)
    const plan = resolveMemoryRetrievalPlan(query);
    const graphRecall = this.graphRecall;
    const graph = await resolveMemoryGraphSearchOptions(graphRecall, query, records, admitted, {
      ...(plan?.graphDepth !== undefined ? { depth: plan.graphDepth } : {}),
      ...(plan?.graphWeight !== undefined ? { weight: plan.graphWeight } : {})
    });
    const lexical = resolveMemoryLexicalSearchOptions(this.lexicalRecall, query, records, admitted);
    const { embedder, selector } = this.options;
    const legs = { embedding, graph, lexical, embedder, gistCache: this.gistCache, selector };
    return searchAdmittedMemory(records, admitted, query, legs); // (5)
  }

  async indexVectors(): Promise<number> {
    const embedder = this.options.embedder;
    if (embedder === undefined) return 0;
    const space = embedder.id ?? "unknown";
    const stored = this.db.prepare("SELECT id FROM vectors WHERE space = ?").all(space);
    const known = new Set(stored.map((row) => String(row.id)));
    const missing = (await this.list()).filter((record) => !known.has(record.id));
    const texts = missing.map((record) => memoryRecordEmbeddingText(record));
    const vectors = await embedTextsBatched(embedder, texts, "document"); // (6)
    const insert = this.db.prepare("INSERT OR REPLACE INTO vectors VALUES (?, ?, ?)");
    let written = 0;
    missing.forEach((record, i) => {
      const result = vectors[i];
      if (result === undefined || result.degraded === true) return;
      insert.run(space, record.id, JSON.stringify(result.vector));
      written += 1;
    });
    return written;
  }

  async vectorSearch(given: MemoryVectorSearchRequest) {
    const request = memoryVectorSearchRequest(given), embedder = this.options.embedder;
    if (embedder === undefined || request.recordIds.length === 0) return undefined;
    const [query] = await embedTextsBatched(embedder, [request.text], "query");
    const marks = request.recordIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT id, vec FROM vectors WHERE space = ? AND id IN (${marks})`)
      .all(embedder.id ?? "unknown", ...request.recordIds); // (7)
    return {
      queryEmbedding: query?.vector ?? [],
      matches: rows.map((row) => ({ id: String(row.id), vector: JSON.parse(String(row.vec)) })),
      ...(embedder.id !== undefined ? { embedderId: embedder.id } : {})
    };
  }
}

export async function main(embedder: MemoryEmbedder) {
  const db = new DatabaseSync(":memory:");
  const store = new NotesSqliteStore(db, { embedder, graph: true, lexical: true });
  const note = { scope: "global" as const, tags: [], importance: 0.5 };
  await store.put({ ...note, content: "Marisol owns the ledger reconciliation." });
  await store.put({ ...note, content: "The ledger reconciliation moved to the week of 9 March." });
  await store.indexVectors();
  const hits = await store.search({ text: "When is Marisol's deadline?", scopes: ["global"] });
  for (const hit of hits) console.log(`${hit.score.toFixed(2)} ${hit.record.content}`);
  db.close();
  return hits;
}
