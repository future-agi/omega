// MemoryEventInput: `kind` decides which other fields `append` requires. A content kind needs
// `content`; a control kind names its target, and `promote` needs a decision, `delete` a reason.
import {
  createGroundTruthReceipt,
  createMemoryEventLog,
  createMemoryScopeRef,
  createPromotionDecision,
  MemoryEventLogError,
  type MemoryEventInput
} from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" }); // (1)
const agent = { id: "support-agent", source: "conversation" } as const;
const reviewer = { id: "reviewer", source: "user" } as const;

export async function main() {
  const log = createMemoryEventLog();
  const append = (input: MemoryEventInput) => {
    try {
      return log.append(input).kind;
    } catch (error) {
      return (error as MemoryEventLogError).code;
    }
  };
  const by = { scope, producer: agent };
  const plan = log.append({ ...by, kind: "claim", content: { data: { plan: "pro" } } });
  const phone = log.append({ ...by, kind: "observe", content: { text: "555 0100" } });

  return {
    noContent: append({ ...by, kind: "lesson", content: { text: "  " } }), // (2)
    noTarget: append({ ...by, kind: "redact", reason: "PII" }), // (3)
    noReason: append({ ...by, kind: "delete", targetEventId: phone.id }),
    redact: append({ ...by, kind: "redact", targetEventId: phone.id, reason: "PII" }),
    promote: append({
      kind: "promote",
      scope,
      producer: reviewer,
      targetEventId: plan.id,
      promotionDecision: approve(plan.id) // (4)
    }),
    tier: log.effectiveTier(plan.id)
  };
}

/** A promotion decision backed by one passed human review of the event. */
function approve(eventId: string) {
  const subject = { kind: "memory", id: eventId } as const;
  const receipt = createGroundTruthReceipt({
    subject,
    verifier: { id: "reviewer", kind: "human_review", trustTier: "strong", independent: true },
    checks: [{ id: "billing-record", status: "passed", assertions: ["Invoice shows the Pro plan"] }]
  });
  return createPromotionDecision({
    decision: "promote",
    subject,
    reason: "Checked in billing.",
    groundTruthReceipts: [receipt]
  });
}

if (process.argv[1] === import.meta.filename) console.log(await main());
