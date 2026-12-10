// RetentionRunOptions.dryRun and now: rehearse a sweep, and set the instant ages are measured from.
import { applyRetentionPolicy } from "@omega/memory";
import { newLog, observe } from "../../event-log-helpers.ts";

export async function main() {
  const log = newLog();
  observe(log, "chat-may", "session", "2026-05-01T09:00:00.000Z", "Asked about the spring offsite");
  observe(log, "chat-sep", "session", "2026-09-20T09:00:00.000Z", "Asked about the Q4 roadmap");
  const policy = { rules: { session: { maxAgeMs: 90 * 24 * 60 * 60 * 1000 } } };
  const june = () => "2026-06-01T00:00:00.000Z";
  const september = () => "2026-09-24T12:00:00.000Z";

  const inJune = applyRetentionPolicy(log, policy, { now: june, dryRun: true }); // (1)
  const rehearsal = applyRetentionPolicy(log, policy, { now: september, dryRun: true }); // (2)
  const eventsBefore = log.list().length;
  const run = applyRetentionPolicy(log, policy, { now: september }); // (3)
  const eventsAfter = log.list().length;

  console.log(`dry run in June: would tombstone [${inJune.tombstoned.join(", ")}]`);
  console.log(`dry run in September: would tombstone [${rehearsal.tombstoned.join(", ")}]`);
  console.log(`events after the dry runs: ${eventsBefore}, after the real run: ${eventsAfter}`);
  console.log(`chat-may deleted: ${log.isDeleted("chat-may")}`);
  return { inJune, rehearsal, run, eventsBefore, eventsAfter };
}

if (process.argv[1] === import.meta.filename) await main();
