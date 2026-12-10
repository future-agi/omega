// OpenTemporalDecisionInput: open a contradiction decision, or close a clean succession at once.
import {
  MemoryTemporalError,
  adjudicateTemporalWrite,
  createBitemporalEnvelope,
  type OpenTemporalDecisionInput,
  type TemporalSourceAuthority
} from "@omega/memory";

const fact = (id: string, validFrom: string, authority: TemporalSourceAuthority) =>
  ({ id, authority, envelope: createBitemporalEnvelope({ validFrom, recordedAt: validFrom }) });

const base: OpenTemporalDecisionInput = {
  id: "dec-hours", // (1)
  openedAt: "2026-03-02T09:00:00.000Z",
  scopeKey: "workspace:acme", // (2)
  held: fact("hours-9am", "2025-01-01", "human"), // (3)
  incoming: fact("hours-8am", "2026-03-01", "human"),
  basis: "content-key", // (4)
  subjectKey: "office.opening-hours",
  heldSummary: "opens 9am", // (5)
  incomingSummary: "opens 8am"
};

export async function main() {
  const clean = adjudicateTemporalWrite(base); // (6)
  const weaker = adjudicateTemporalWrite({
    ...base, incoming: fact("hours-8am", "2026-03-01", "observed")
  });
  const show = (label: string, { decision, plan }: ReturnType<typeof adjudicateTemporalWrite>) =>
    console.log(`${label}: ${decision.status}, by ${decision.resolution?.by ?? "nobody yet"}, ` +
      `plan ${plan === undefined ? "none" : "ready"}`);
  show("same authority", clean);
  show("weaker source", weaker);

  const refusals: Record<string, string> = {};
  for (const [label, input] of [
    ["empty scopeKey", { ...base, scopeKey: "" }],
    ["same fact twice", { ...base, incoming: base.held }],
    ["bad openedAt", { ...base, openedAt: "soon" }]
  ] as const) {
    try {
      adjudicateTemporalWrite(input);
    } catch (error) {
      if (!(error instanceof MemoryTemporalError)) throw error;
      refusals[label] = error.code; // (7)
    }
  }
  console.log(`refused: ${JSON.stringify(refusals)}`);
  return { clean, weaker, refusals };
}

if (process.argv[1] === import.meta.filename) await main();
