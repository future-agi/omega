// MemorySqliteEventStoreOptions: `databasePath` (the SQLite file) and `timeoutMs` (how long a write
// waits for another connection's lock before it fails).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  createMemorySqliteEventStore
} from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

export async function main(databasePath = join(mkdtempSync(join(tmpdir(), "omega-db-")), "m.db")) {
  const log = createMemoryEventLog({
    eventStore: createMemorySqliteEventStore({ databasePath, timeoutMs: 250 }) // (1)
  });
  log.append({ kind: "observe", scope, producer, content: { text: "Ada prefers email." } });

  const other = new DatabaseSync(databasePath); // (2)
  other.exec("BEGIN IMMEDIATE");
  let blocked = "";
  try {
    log.append({ kind: "observe", scope, producer, content: { text: "Written while locked." } });
  } catch (error) {
    blocked = (error as Error).message; // (3)
  }
  other.exec("ROLLBACK");
  log.close?.(); // (4)

  const reopened = createMemoryEventLog({
    eventStore: createMemorySqliteEventStore({ databasePath })
  });
  const stored = reopened.list().map((event) => event.content?.text);
  const chainOk = reopened.verifyChain().ok;
  reopened.close?.();
  return { blocked, stored, chainOk };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
