// Torn-tail recovery: a crash in the middle of an append leaves half a line. Opening the log
// quarantines that line without writing the file; the first append cuts it off and keeps going;
// `strictLoad` refuses instead.
import { appendFileSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryEventLog, createMemoryScopeRef, MemoryEventLogError } from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
const producer = { id: "desk", source: "user" } as const;
const crash = (filePath: string) => appendFileSync(filePath, '{"protocol":"omega-memory-event');

export async function main(filePath = join(mkdtempSync(join(tmpdir(), "omega-torn-")), "e.jsonl")) {
  const log = createMemoryEventLog({ filePath });
  log.append({ kind: "observe", scope, producer, content: { text: "one" } });
  log.append({ kind: "observe", scope, producer, content: { text: "two" } });
  crash(filePath); // (1)
  const before = statSync(filePath).size;

  const recovered = createMemoryEventLog({ filePath }); // (2)
  const report = recovered.loadReport();
  console.log(`loaded ${report?.loadedEvents} events; torn tail seen: ${report?.tornTail}, cut: ${report?.truncatedTornTail}`);
  for (const line of report?.quarantined ?? []) {
    console.log(`quarantined line ${line.line}: ${line.code} (${line.reason})`);
  }
  console.log(`opening changed the file by ${before - statSync(filePath).size} bytes`);
  recovered.append({ kind: "observe", scope, producer, content: { text: "three" } }); // (3)
  console.log(`after one more append: ${JSON.stringify(recovered.verifyChain())}, cut: ${recovered.loadReport()?.truncatedTornTail}`);

  crash(filePath);
  try {
    createMemoryEventLog({ filePath, strictLoad: true }); // (4)
  } catch (error) {
    console.log(`strictLoad: ${(error as MemoryEventLogError).code}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();
