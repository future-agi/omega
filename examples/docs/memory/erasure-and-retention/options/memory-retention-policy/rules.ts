// MemoryRetentionPolicy.rules: one rule per scope kind, with an age, a count or a tier floor.
import { applyRetentionPolicy } from "@omega/memory";
import { newLog, observe } from "../../event-log-helpers.ts";

const DAY = 24 * 60 * 60 * 1000;

export async function main() {
  const log = newLog();
  observe(log, "chat-may", "session", "2026-05-01T09:00:00.000Z", "Asked about the spring offsite");
  observe(log, "chat-sep", "session", "2026-09-20T09:00:00.000Z", "Asked about the Q4 roadmap");
  observe(log, "pref-1", "user", "2026-09-01T09:00:00.000Z", "Prefers email");
  observe(log, "pref-2", "user", "2026-09-10T09:00:00.000Z", "Prefers short answers");
  observe(log, "pref-3", "user", "2026-09-20T09:00:00.000Z", "Works in Lisbon");
  observe(log, "draft", "workspace", "2026-09-23T09:00:00.000Z", "Refunds may take 10 days");

  const report = applyRetentionPolicy(log, {
    rules: {
      session: { maxAgeMs: 90 * DAY }, // (1)
      user: { maxEvents: 2 }, // (2)
      workspace: { tierFloor: "durable" } // (3)
    }
  }, { now: () => "2026-09-24T12:00:00.000Z" });

  for (const tombstone of log.listTombstones()) {
    console.log(`${tombstone.targetEventId}: ${tombstone.reason}`);
  }
  console.log(`kept: ${report.skipped.join(", ")}`);
  return { report, log };
}

if (process.argv[1] === import.meta.filename) await main();
