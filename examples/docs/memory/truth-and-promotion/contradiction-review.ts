import { setTimeout as later } from "node:timers/promises";
import {
  InMemoryMemoryStore,
  MemoryTemporalError,
  buildMemoryContradictionQueue,
  createBitemporalEnvelope,
  openTemporalContradictionDecision,
  resolveMemoryContradiction,
  resolveTemporalContradictionDecision
} from "@omega/memory";

async function outcome(action: () => unknown): Promise<string> {
  try {
    await action();
    return "accepted";
  } catch (error) {
    return error instanceof MemoryTemporalError ? error.code : (error as { code: string }).code;
  }
}

export async function main() {
  const store = new InMemoryMemoryStore();
  const org = { scope: "org" as const, orgId: "acme", tags: [], importance: 0.95 };
  await store.put({ ...org, content: "Vendor invoices above 10,000 USD need a second approver." });
  await later(5);
  await store.put({ ...org, content: "Vendor invoices above 50,000 USD need a second approver." });
  const [brief] = buildMemoryContradictionQueue(await store.list("org"));
  const resolve = (reviewer: { kind: "human" | "agent"; id: string }) => () =>
    resolveMemoryContradiction({ brief: brief!, reviewer, resolution: "newer_supersedes_older", authenticatedCaller: { id: reviewer.id } });

  const fact = (id: string, validFrom: string) => ({
    id, authority: "human" as const,
    envelope: createBitemporalEnvelope({ validFrom, recordedAt: validFrom })
  });
  const decision = openTemporalContradictionDecision({
    id: "dec-1", openedAt: "2026-09-25", scopeKey: "acme",
    basis: "explicit", subjectKey: "invoices",
    held: fact("rule-2025", "2025-01-01"), incoming: fact("rule-2024", "2024-06-01"), // (1)
    heldSummary: "10,000 USD", incomingSummary: "50,000 USD"
  });
  const close = (by: string) => () => resolveTemporalContradictionDecision(decision,
    { at: "2026-09-25", by, verdict: "keep-held", rationale: "The 2025 rule stands." }, { authenticatedCaller: by });

  const results = {
    "record-store conflict, agent": await outcome(resolve({ kind: "agent", id: "ap-bot" })), // (2)
    "record-store conflict, person": await outcome(resolve({ kind: "human", id: "dana@acme" })),
    [`temporal ${decision.conflictClass}, system`]: await outcome(close("system")), // (3)
    [`temporal ${decision.conflictClass}, ops-bot`]: await outcome(close("ops-bot")) // (4)
  };
  for (const [label, result] of Object.entries(results)) console.log(`${label}: ${result}`);
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
