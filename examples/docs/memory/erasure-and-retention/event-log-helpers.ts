// Shared setup for the retention examples: a small event log with fixed ids and timestamps, and a
// helper that promotes an event through a passing receipt. Not shown on the page.
import {
  createGroundTruthReceipt,
  createMemoryEventLog,
  createMemoryScopeRef,
  createPromotionDecision,
  type MemoryEvent,
  type MemoryEventLog
} from "@omega/memory";

export const producer = { id: "support-agent", source: "conversation" as const };

export const scopes = {
  session: createMemoryScopeRef({ id: "session-42", scope: "session", userId: "alice", sessionId: "42" }),
  user: createMemoryScopeRef({ id: "user-alice", scope: "user", userId: "alice" }),
  workspace: createMemoryScopeRef({ id: "workspace-acme", scope: "workspace", workspaceId: "acme" })
};

export function newLog(): MemoryEventLog {
  return createMemoryEventLog({ now: () => "2026-09-24T12:00:00.000Z" });
}

export function observe(log: MemoryEventLog, id: string, scope: keyof typeof scopes, recordedAt: string, text: string): MemoryEvent {
  return log.append({ id, kind: "observe", scope: scopes[scope], producer, recordedAt, content: { text } });
}

export function promote(log: MemoryEventLog, event: MemoryEvent): void {
  const receipt = createGroundTruthReceipt({
    id: `gtr-${event.id}`,
    generatedAt: "2026-09-01T00:00:00.000Z",
    subject: { kind: "memory", id: event.id },
    verifier: { id: "policy-owner", kind: "human_review", trustTier: "strong", independent: true },
    checks: [{ id: "reviewed", status: "passed", assertions: ["a person confirmed the text"] }]
  });
  const promotionDecision = createPromotionDecision({
    id: `promo-${event.id}`,
    decidedAt: "2026-09-01T00:00:00.000Z",
    decision: "promote",
    subject: { kind: "memory", id: event.id },
    reason: "Reviewed and confirmed",
    groundTruthReceipts: [receipt]
  });
  log.append({ kind: "promote", scope: event.scope, producer, targetEventId: event.id, promotionDecision });
}
