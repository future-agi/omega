// Retention on the governed event log: rehearse, apply, and read what the sweep recorded.
import { applyRetentionPolicy, createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog(); // (1)
  const session = createMemoryScopeRef({ id: "session-42", scope: "session", sessionId: "42" });
  const producer = { id: "support-agent", source: "conversation" as const };
  log.append({ id: "chat-may", kind: "observe", scope: session, producer,
    recordedAt: "2026-05-01T09:00:00.000Z", content: { text: "Asked about the spring offsite" } });
  log.append({ id: "chat-sep", kind: "observe", scope: session, producer,
    recordedAt: "2026-09-20T09:00:00.000Z", content: { text: "Asked about the Q4 roadmap" } });

  const policy = { rules: { session: { maxAgeMs: 90 * 24 * 60 * 60 * 1000 } } }; // (2)
  const now = () => "2026-09-24T12:00:00.000Z";
  const rehearsal = applyRetentionPolicy(log, policy, { now, dryRun: true }); // (3)
  const report = applyRetentionPolicy(log, policy, { now });

  console.log(`rehearsal would tombstone: ${rehearsal.tombstoned.join(", ")}`);
  console.log(`tombstoned: ${report.tombstoned.join(", ")}; kept: ${report.skipped.join(", ")}`);
  console.log(`reason: ${log.listTombstones()[0]?.reason}`); // (4)
  console.log(`events in the log: ${log.list().length}, chain verifies: ${log.verifyChain().ok}`);
  return { rehearsal, report, log };
}

if (process.argv[1] === import.meta.filename) await main();
