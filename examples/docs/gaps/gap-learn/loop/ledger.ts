// Track what improved: a ledger of measured changes across components. It answers what improved,
// what regressed and what to work on next, and survives a restart through JSON.
import { SelfImprovementLedger, createSelfImprovementLedger } from "@omega/core";

export async function main() {
  const ledger = createSelfImprovementLedger({ clock: () => "2026-09-27T09:00:00.000Z" }); // (1)
  const lookup = { component: "tool", target: "lookup_order", metric: "success rate" } as const;
  const refunds = { component: "skill", target: "refund_policy", metric: "held-out pass rate" } as const;
  ledger.record({ ...lookup, change: "retry on timeout", before: 0.62, after: 0.91 });
  ledger.record({ ...refunds, change: "state the refund window", before: 0.5, after: 0.9 });
  ledger.record({ ...refunds, change: "shorter answers", before: 0.9, after: 0.7 }); // (2)
  ledger.record({ ...lookup, change: "cache recent orders", before: 0.91, after: 0.97 });

  for (const { component, improvements, netDelta } of ledger.summary()) {
    console.log(`${component}: ${improvements} changes, net ${netDelta.toFixed(2)}`);
  }
  const trend = ledger.trajectory("lookup_order").map((point) => point.value);
  console.log(`lookup_order: ${trend.join(" -> ")}`);
  for (const { target, from, to } of ledger.regressions()) {
    console.log(`regressed: ${target} ${from} -> ${to}`);
  }
  for (const target of ledger.improvementTargets()) { // (3)
    console.log(`next: ${target.target} (${target.reason}, ${target.latest}, ${target.stage})`);
  }
  const saved = JSON.stringify(ledger.toJSON()); // (4)
  const restored = SelfImprovementLedger.fromJSON(JSON.parse(saved));
  console.log(`after restore: ${restored.history().length} entries`);
  return { ledger, restored };
}

if (process.argv[1] === import.meta.filename) await main();
