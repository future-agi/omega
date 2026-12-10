// Test plumbing for the code shared by the nine backend pages in this directory, never shown on a
// page: open each store over its stand-in with the store's own client, and report how many records
// the backend itself holds. The agent and record-management tests run the same page code on each.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import {
  CassandraMemoryStore,
  ElasticMemoryStore,
  MongoDbMemoryStore,
  MySqlMemoryStore,
  OpenSearchMemoryStore,
  PgVectorMemoryStore,
  RedisMemoryStore,
  SqliteVectorMemoryStore,
  openSupabasePgVectorStore,
  type MemoryRecord,
  type MemoryStore
} from "@omega/memory";
import { startCassandraStandIn } from "./cassandra-stand-in.ts";
import { startMongoStandIn } from "./mongodb-stand-in.ts";
import { startMySqlStandIn } from "./mysql-stand-in.ts";
import { pgStandIn } from "./pgvector-stand-in.ts";
import { startRedisStandIn } from "./redis-stand-in.ts";
import { startSearchStandIn } from "./search-stand-in.ts";

export type BackendStore = MemoryStore & {
  close(): Promise<void>;
  putExact(record: MemoryRecord): Promise<MemoryRecord>;
};

export interface OpenedBackend {
  readonly store: BackendStore;
  /** How many records the backend itself holds, read from the stand-in, not through the store. */
  records(): number;
}

export interface Backend {
  readonly name: string;
  open(t: TestContext): Promise<OpenedBackend>;
}

export const BACKENDS: readonly Backend[] = [
  {
    name: "SQLite + vector",
    async open(t) {
      const dir = mkdtempSync(join(tmpdir(), "omega-m06-backend-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, "memory.db");
      const store = await SqliteVectorMemoryStore.open(file);
      const records = () => {
        const db = new DatabaseSync(file);
        const row = db.prepare("SELECT COUNT(*) AS n FROM omega_memory_records").get();
        db.close();
        return Number(row?.n);
      };
      return { store, records };
    }
  },
  {
    name: "pgvector",
    async open() {
      const client = pgStandIn();
      const store = await PgVectorMemoryStore.open({ client });
      return { store, records: () => client.records.get("omega_memory_records")?.size ?? 0 };
    }
  },
  {
    name: "Supabase",
    async open() {
      const client = pgStandIn();
      const store = await openSupabasePgVectorStore({ client });
      return { store, records: () => client.records.get("omega_memory_records")?.size ?? 0 };
    }
  },
  {
    name: "Redis",
    async open(t) {
      const server = await startRedisStandIn();
      t.after(() => server.close());
      const store = await RedisMemoryStore.open({ redis: { port: server.port } });
      const hash = () => server.databases.get(0)?.get("omega_memory:records") as Map<string, string> | undefined;
      return { store, records: () => hash()?.size ?? 0 };
    }
  },
  {
    name: "MongoDB",
    async open(t) {
      const server = await startMongoStandIn();
      t.after(() => server.close());
      const store = await MongoDbMemoryStore.open({ mongo: { port: server.port } });
      const docs = () => server.databases.get("omega_memory")?.get("omega_memory_records") ?? [];
      return { store, records: () => docs().length };
    }
  },
  {
    name: "MySQL",
    async open(t) {
      const server = await startMySqlStandIn();
      t.after(() => server.close());
      const store = await MySqlMemoryStore.open({ mysql: { port: server.port, database: "omega" } });
      return { store, records: () => server.tables.get("omega.omega_memory_records")?.length ?? 0 };
    }
  },
  {
    name: "Cassandra",
    async open(t) {
      const server = await startCassandraStandIn();
      t.after(() => server.close());
      const store = await CassandraMemoryStore.open({ cassandra: { port: server.port } });
      return { store, records: () => server.tables.get("omega_memory.omega_records")?.length ?? 0 };
    }
  },
  {
    name: "Elasticsearch",
    async open(t) {
      const server = await startSearchStandIn();
      t.after(() => server.close());
      const store = await ElasticMemoryStore.open({ elastic: { url: server.url } });
      return { store, records: () => server.indices.get("omega_memory_records")?.docs.size ?? 0 };
    }
  },
  {
    name: "OpenSearch",
    async open(t) {
      const server = await startSearchStandIn({ distribution: "opensearch" });
      t.after(() => server.close());
      const store = await OpenSearchMemoryStore.open({ opensearch: { url: server.url } });
      return { store, records: () => server.indices.get("omega_memory_records")?.docs.size ?? 0 };
    }
  }
];
