// What erasure does not reach: a delete on the governed event log hides the content, but the
// original line stays in the log file.
import { readFile } from "node:fs/promises";
import { createMemoryEventLog, createMemoryScopeRef, exportScope } from "@omega/memory";

export async function forgetOnTheEventLog(filePath: string) {
  const log = createMemoryEventLog({ filePath });
  const user = createMemoryScopeRef({ id: "user-alice", scope: "user", userId: "alice" });
  const producer = { id: "support-agent", source: "conversation" as const };
  const phone = log.append({ kind: "observe", scope: user, producer,
    content: { text: "Alice's phone number is +351 912 345 678." } });
  log.append({ kind: "delete", scope: user, producer, targetEventId: phone.id, // (1)
    reason: "Erasure request from the data subject" });

  const exported = exportScope(log, user); // (2)
  const file = await readFile(filePath, "utf8"); // (3)
  console.log(`deleted in the log: ${log.isDeleted(phone.id)}`);
  const { events, tombstones } = exported;
  console.log(`events in an export: ${events.length}, tombstones: ${tombstones.length}`);
  console.log(`phone number still in the log file: ${file.includes("912 345 678")}`);
  return { exported, file };
}

// Plumbing for CI, not part of the example: a throwaway directory for the log file.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-docs-event-log-"));
  try {
    return await forgetOnTheEventLog(join(dir, "memory.jsonl"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
