// MemoryEventLogOptions: `fsync` (flush each append to disk) and `strictLoad` (refuse a file with a
// line that does not load, instead of skipping it).
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryEventLog, createMemoryScopeRef, MemoryEventLogError } from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;

export async function main(dir = mkdtempSync(join(tmpdir(), "omega-log-"))) {
  const durable = createMemoryEventLog({ filePath: join(dir, "durable.jsonl") }); // (1)
  durable.append({ kind: "observe", scope, producer, content: { text: "flushed to disk" } });

  const fast = createMemoryEventLog({ filePath: join(dir, "fast.jsonl"), fsync: false }); // (2)
  fast.append({ kind: "observe", scope, producer, content: { text: "left to the OS" } });

  const filePath = join(dir, "damaged.jsonl");
  const log = createMemoryEventLog({ filePath });
  log.append({ kind: "observe", scope, producer, content: { text: "first" } });
  appendFileSync(filePath, "{not json\n"); // a damaged line in the middle of the file
  log.append({ kind: "observe", scope, producer, content: { text: "second" } });

  const tolerant = createMemoryEventLog({ filePath }); // (3)
  let strict = "";
  try {
    createMemoryEventLog({ filePath, strictLoad: true }); // (4)
  } catch (error) {
    strict = (error as MemoryEventLogError).code;
  }
  return { loaded: tolerant.list().length, report: tolerant.loadReport(), strict };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
