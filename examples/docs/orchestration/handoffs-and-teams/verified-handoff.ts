// Handoffs and teams: a verified handoff. When one stage checks another's work, carry the result
// forward: on a pass, the exact check to re-run; on a fail, the refutation to reconcile with. The
// functions only shape data and text; running the model and the command is yours.
import { buildReconciliationPrompt, makeVerifiedHandoff } from "@omega/core";

export async function main() {
  const passed = makeVerifiedHandoff({
    verified: true,
    scoredHandoff: {
      verificationCommand: "node check-total.mjs 64.80",
      observedOutput: "ok total=64.80"
    },
    refutation: { reason: "ignored on a pass" } // (1)
  });
  const failed = makeVerifiedHandoff({
    verified: false,
    refutation: {
      role: "price-checker",
      reason: "Tax applied twice.",
      evidence: "expected 64.80, got 69.98"
    }
  });
  const blank = { verificationCommand: " " };
  const empty = makeVerifiedHandoff({ verified: true, scoredHandoff: blank }); // (2)

  const next = buildReconciliationPrompt(failed, "Quote: total $69.98"); // (3)
  const clipped = buildReconciliationPrompt(failed, "", { maxFieldChars: 80 }); // (4)
  return { passed, failed, empty, next, clipped };
}

if (process.argv[1] === import.meta.filename) {
  const { next } = await main();
  console.log(next);
}
