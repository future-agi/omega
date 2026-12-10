// MemoryEventLogOptions: where the log keeps its events. `filePath` (JSONL), `eventStore` (any
// MemoryEventStore, here SQLite), neither (memory only), or both (refused).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  createMemorySqliteEventStore,
  MemoryEventLogError,
  type MemoryEventLog
} from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;
const note = (log: MemoryEventLog, text: string) =>
  log.append({ kind: "observe", scope, producer, content: { text } });

export async function main(dir = mkdtempSync(join(tmpdir(), "omega-log-"))) {
  const filePath = join(dir, "events.jsonl");
  note(createMemoryEventLog({ filePath }), "kept in a JSONL file"); // (1)
  const fromFile = createMemoryEventLog({ filePath }).list().length;

  const databasePath = join(dir, "events.db");
  const sqliteLog = () =>
    createMemoryEventLog({ eventStore: createMemorySqliteEventStore({ databasePath }) });
  const sqlite = sqliteLog();
  note(sqlite, "kept in SQLite"); // (2)
  sqlite.close?.();
  const reopened = sqliteLog();
  const fromSqlite = reopened.list().length;
  reopened.close?.();

  const inMemory = createMemoryEventLog(); // (3)
  note(inMemory, "gone when the process exits");

  let both = "";
  try {
    const eventStore = createMemorySqliteEventStore({ databasePath });
    createMemoryEventLog({ filePath, eventStore });
  } catch (error) {
    both = (error as MemoryEventLogError).code; // (4)
  }
  return { fromFile, fromSqlite, inMemoryReport: inMemory.loadReport(), both };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
