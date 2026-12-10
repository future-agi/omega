// What deleting does to the files: a record store's document and an event log both grow, because a
// removal is recorded, not erased. Prints the byte counts the page's sizing table quotes.
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileMemoryStore,
  applyRetentionPolicy,
  createMemoryEventLog,
  createMemoryScopeRef
} from "@omega/memory";

const DAY_MS = 24 * 60 * 60 * 1000;

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-growth-"));
  try {
    const storePath = join(dir, "memory.json");
    const store = new FileMemoryStore(storePath, { encryption: false });
    const ids: string[] = [];
    for (let n = 0; n < 100; n += 1) {
      const record = await store.put({
        scope: "workspace", workspaceId: "acme", content: `Fact number ${n}`, tags: [], importance: 0.5
      });
      ids.push(record.id);
    }
    const written = statSync(storePath).size;
    const document = JSON.parse(readFileSync(storePath, "utf8")) as { records: unknown[]; operations: unknown[] };
    const share = (part: unknown[]) => JSON.stringify(part, null, 2).length;
    for (const id of ids.slice(0, 50)) await store.delete(id);
    const afterDelete = JSON.parse(readFileSync(storePath, "utf8")) as { records: unknown[]; operations: unknown[] };

    const logPath = join(dir, "events.jsonl");
    const log = createMemoryEventLog({ filePath: logPath });
    const scope = createMemoryScopeRef({ id: "session-1", scope: "session", sessionId: "1" });
    for (let n = 0; n < 6; n += 1) {
      log.append({
        kind: "observe", scope, producer: { id: "desk", source: "conversation" },
        recordedAt: "2026-01-01T00:00:00.000Z", content: { text: `Old note ${n}` }
      });
    }
    const logBefore = statSync(logPath).size;
    const report = applyRetentionPolicy(log, { rules: { session: { maxAgeMs: 30 * DAY_MS } } }, {
      now: () => "2026-09-01T00:00:00.000Z"
    });

    const lines = [
      `record store, 100 records: ${written} bytes ` +
        `(records ${share(document.records)} bytes, operation log ${share(document.operations)} bytes)`,
      `after deleting 50: ${statSync(storePath).size} bytes, ` +
        `${afterDelete.records.length} records, ${afterDelete.operations.length} operation-log entries`,
      `event log, 6 events: ${logBefore} bytes`,
      `after retention removes all 6: ${statSync(logPath).size} bytes, ` +
        `${log.list().length} events (${report.tombstoned.length} tombstones), ` +
        `chain ok: ${log.verifyChain().ok}`
    ];
    for (const line of lines) console.log(line);
    return { lines, written, deleted: statSync(storePath).size, logBefore, logAfter: statSync(logPath).size };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
