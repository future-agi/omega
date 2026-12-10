import {
  MemoryEventLogError,
  createGroundTruthReceipt,
  createMemoryEventLog,
  createMemoryScopeRef,
  createMemoryTranslator,
  createPromotionDecision,
  type PromotionDecisionKind
} from "@omega/memory";

const scope = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
const agent = { id: "billing-agent", source: "runtime" as const };
const reviewer = { id: "dana@acme.example", source: "user" as const };

function decide(eventId: string, decision: PromotionDecisionKind) {
  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id: eventId },
    verifier: { id: reviewer.id, kind: "human_review", trustTier: "strong", independent: true },
    checks: [{ id: "review", status: "passed", assertions: ["Checked against the terms page."] }]
  });
  return createPromotionDecision({
    decision, subject: { kind: "memory", id: eventId },
    reason: "Reviewed.", groundTruthReceipts: [receipt]
  });
}

export async function main() {
  const log = createMemoryEventLog();
  const say = (kind: "observe" | "claim", text: string) =>
    log.append({ kind, scope, producer: agent, content: { text } });
  const seen = say("observe", "The customer paid invoice 1182 on 3 March.");
  const terms = say("claim", "Invoices are due in 30 days.");
  const rumour = say("claim", "Late fees are waived in March.");

  const refusals: Record<string, string> = {};
  const promote = (label: string, targetEventId: string, decision: ReturnType<typeof decide>) => {
    try {
      log.append({
        kind: "promote", scope, producer: reviewer, targetEventId, promotionDecision: decision
      });
    } catch (error) {
      if (!(error instanceof MemoryEventLogError)) throw error;
      refusals[label] = error.code;
    }
  };
  promote("decision about another event", rumour.id, decide(terms.id, "promote")); // (1)
  promote("a needs_human decision", rumour.id, decide(rumour.id, "needs_human")); // (2)
  promote("a promote decision", terms.id, decide(terms.id, "promote"));

  const view = createMemoryTranslator({ id: "billing-view", version: "1", scope }).translate(log);
  const tiers = Object.fromEntries(
    [seen, terms, rumour].map((event) => [event.content?.text, log.effectiveTier(event.id)]));
  for (const [text, tier] of Object.entries(tiers)) console.log(`${tier}: ${text}`); // (3)
  console.log(`refused: ${JSON.stringify(refusals)}`);
  console.log(`in the agent's view: ${view.entries.map((entry) => entry.text).join(" | ")}`); // (4)
  return { tiers, refusals, view };
}

if (process.argv[1] === import.meta.filename) await main();
