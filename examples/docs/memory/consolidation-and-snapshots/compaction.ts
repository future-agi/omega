// Bounded compaction: tombstone at most N memories that are old, never promoted and cited by no
// summary, oldest first. A dry run reports the same decision without writing.
import { compactLowValueMemories, createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "agent:ops", scope: "agent", agentId: "ops" });
  const producer = { id: "ops-bot", source: "learning" } as const;
  const note = (text: string, recordedAt: string) =>
    log.append({ kind: "observe", scope, producer, content: { text }, recordedAt });
  note("Disk alert on host a1.", "2026-01-01T00:00:00.000Z");
  note("Disk alert on host b2.", "2026-02-01T00:00:00.000Z");
  note("Disk alert on host c3.", "2026-03-01T00:00:00.000Z");
  note("Backups moved to 02:00.", "2026-09-20T00:00:00.000Z"); // recent

  const policy = { scope, decayAgeMs: 30 * 24 * 3_600_000, maxEvictions: 2 }; // (1)
  const clock = { now: () => "2026-09-25T00:00:00.000Z" };
  const rehearsal = compactLowValueMemories(log, policy, { ...clock, dryRun: true }); // (2)
  const run = compactLowValueMemories(log, policy, clock);
  const text = (id: string) => log.getEvent(id)?.content?.text;
  return {
    rehearsed: { evicted: rehearsal.evicted.map(text), tombstones: rehearsal.tombstones.length },
    evicted: run.evicted.map(text), // (3)
    retained: run.retained.map(text),
    reason: log.listTombstones()[0]?.reason
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
