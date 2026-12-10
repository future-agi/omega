// WorkQueueOptions: `filePath` keeps the queue in a JSONL event log, `eventStore` in another store
// such as SQLite. Either way the queue replays the log when it opens; with neither it is in memory.
import { createWorkQueue, createWorkQueueSqliteEventStore } from "@omega/core";

export async function main(dir = ".omega") {
  const job = { idempotencyKey: "export-9", kind: "export", payload: { rows: 10_000 } };

  const jsonl = createWorkQueue({ filePath: `${dir}/queue.jsonl` }); // (1)
  jsonl.enqueue(job);
  const sqlite = createWorkQueue({
    eventStore: createWorkQueueSqliteEventStore({
      databasePath: `${dir}/queue.sqlite`, // (2)
      timeoutMs: 2_000
    })
  });
  sqlite.enqueue(job);
  sqlite.close?.();

  const memory = createWorkQueue(); // (3)
  memory.enqueue(job);

  let both = "";
  try {
    const eventStore = createWorkQueueSqliteEventStore({ databasePath: `${dir}/b.sqlite` });
    createWorkQueue({ filePath: `${dir}/a.jsonl`, eventStore });
  } catch (error) {
    both = (error as Error).message;
  }

  const reopened = {
    jsonl: createWorkQueue({ filePath: `${dir}/queue.jsonl` }).size(),
    sqlite: createWorkQueue({
      eventStore: createWorkQueueSqliteEventStore({ databasePath: `${dir}/queue.sqlite` })
    }).size(),
    memory: createWorkQueue().size()
  };
  return { reopened, both };
}

if (process.argv[1] === import.meta.filename) await main();
