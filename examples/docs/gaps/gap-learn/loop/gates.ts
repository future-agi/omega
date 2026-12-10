// The learning loop's immediate gate: compare the base model and the candidate on the same
// held-out tasks. Promote on a net win with no task that used to pass now failing.
import { createOmegaAdaptationPromotionGate } from "@omega/core";

const PASS = { passed: true };
const FAIL = { passed: false };

export async function main() {
  const baseline = { t1: FAIL, t2: FAIL, t3: PASS, t4: PASS };
  const candidate = { t1: PASS, t2: PASS, t3: FAIL, t4: PASS }; // (1)
  const at = "2026-09-27T09:00:00.000Z";
  const strict = createOmegaAdaptationPromotionGate({ baseline, candidate, at });
  const tolerant = createOmegaAdaptationPromotionGate({
    baseline, candidate, at,
    maxRegressions: 1, // (2)
    minNetImprovement: 1
  });
  for (const gate of [strict, tolerant]) {
    console.log(`${gate.decision}: ${gate.reasons.join("; ")}`);
  }
  return { strict, tolerant };
}

if (process.argv[1] === import.meta.filename) await main();
