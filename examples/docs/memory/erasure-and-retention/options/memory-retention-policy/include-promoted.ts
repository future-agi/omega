// MemoryRetentionPolicy.includePromoted: whether promoted (durable) events can be swept.
import { applyRetentionPolicy } from "@omega/memory";
import { newLog, observe, promote } from "../../event-log-helpers.ts";

function oldWorkspaceMemory() {
  const log = newLog();
  const at = "2025-01-10T09:00:00.000Z";
  const policy = observe(log, "refund-policy", "workspace", at, "Refunds take 5 days");
  observe(log, "chat-note", "workspace", at, "A customer asked about refunds");
  promote(log, policy);
  return log;
}

export async function main() {
  const rules = { workspace: { maxAgeMs: 365 * 24 * 60 * 60 * 1000 } };
  const now = () => "2026-09-24T12:00:00.000Z";

  const kept = applyRetentionPolicy(oldWorkspaceMemory(), { rules }, { now }); // (1)
  const swept = applyRetentionPolicy(
    oldWorkspaceMemory(),
    { rules, includePromoted: true }, // (2)
    { now }
  );

  const list = (ids: readonly string[]) => `[${ids.join(", ")}]`;
  for (const [label, report] of [["default", kept], ["includePromoted", swept]] as const) {
    console.log(`${label}: tombstoned ${list(report.tombstoned)}, exempt ${list(report.exempt)}`);
  }
  return { kept, swept };
}

if (process.argv[1] === import.meta.filename) await main();
