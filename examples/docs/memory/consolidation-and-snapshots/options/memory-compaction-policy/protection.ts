// MemoryCompactionPolicy: promoted memories are never evicted, and memories a consolidation
// summary cites are kept unless `protectConsolidatedSources` is false. `scope` limits the run.
import {
  compactLowValueMemories,
  createGroundTruthReceipt,
  createMemoryEventLog,
  createMemoryScopeRef,
  createPromotionDecision,
  runConsolidationCycle
} from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog({ now: () => "2026-01-01T00:00:00.000Z" }); // everything is old
  const scope = createMemoryScopeRef({ id: "agent:ops", scope: "agent", agentId: "ops" });
  const other = createMemoryScopeRef({ id: "agent:web", scope: "agent", agentId: "web" });
  const producer = { id: "ops", source: "learning" } as const;
  const note = (text: string, where = scope) =>
    log.append({ kind: "observe", scope: where, producer, content: { text } });
  const verified = note("Backups run at 02:00.");
  note("Rotate keys monthly.");
  note("Rotate keys monthly."); // repeated: a summary will cite both
  note("Old alert on host a1.");
  note("Old alert on host w9.", other);
  runConsolidationCycle(log, { scope });
  const subject = { kind: "memory" as const, id: verified.id };
  const receipt = createGroundTruthReceipt({
    subject,
    verifier: { id: "sre", kind: "human_review", trustTier: "strong", independent: true },
    checks: [{ id: "cron", status: "passed", assertions: ["crontab shows 02:00"] }]
  });
  const decision = createPromotionDecision({
    decision: "promote", subject, reason: "Checked.", groundTruthReceipts: [receipt]
  });
  const promote = { kind: "promote", scope, producer, targetEventId: verified.id } as const;
  log.append({ ...promote, promotionDecision: decision });

  const base = { scope, decayAgeMs: 0, maxEvictions: 10 }; // (1)
  const clock = { now: () => "2026-09-25T00:00:00.000Z", dryRun: true };
  const text = (id: string) => log.getEvent(id)?.content?.text;
  const kept = compactLowValueMemories(log, base, clock); // (2)
  const unprotected = { ...base, protectConsolidatedSources: false }; // (3)
  const all = compactLowValueMemories(log, unprotected, clock);
  return {
    protected: kept.protected.map(text),
    evicted: kept.evicted.map(text),
    evictedWithoutProtection: all.evicted.map(text)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
