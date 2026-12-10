// HarnessOsPromotionApiDeps and PromotionRollbackOptions: an injected clock stamps the rollback,
// and every rollback the ledger cannot honour is refused with a typed code, never ignored.
import {
  PromotionRollbackError,
  createHarnessOsPromotionApi,
  createPromotionLedger
} from "@omega/core";

export async function main() {
  const nowIso = () => "2026-09-27T09:00:00.000Z";
  const ledger = createPromotionLedger(nowIso);
  const promotion = createHarnessOsPromotionApi({ ledger, nowIso }); // (1)
  const refused = promotion.decide({ subject: { kind: "release", id: "web@2" }, receipts: [] });
  const attempts: Record<string, () => unknown> = {
    "empty reason": () => promotion.rollback(refused.id, { reason: " ", actor: "user:ana" }), // (2)
    "unknown id": () => promotion.rollback("no-such-decision", { reason: "x", actor: "user:ana" }),
    "a refusal": () => promotion.rollback(refused.id, { reason: "x", actor: "user:ana" })
  };
  const codes: Record<string, string> = {};
  for (const [label, attempt] of Object.entries(attempts)) {
    try {
      attempt();
      codes[label] = "accepted";
    } catch (error) {
      codes[label] = (error as PromotionRollbackError).code;
    }
  }
  return { refusedDecision: refused.decision, codes, entries: promotion.ledger.size() };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
