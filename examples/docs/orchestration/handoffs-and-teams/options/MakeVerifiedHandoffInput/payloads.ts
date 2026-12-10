// ScoredHandoff and Refutation: what each field carries, and which values makeVerifiedHandoff
// keeps.
import { makeVerifiedHandoff } from "@omega/core";

export async function main() {
  const pass = makeVerifiedHandoff({
    verified: true,
    scoredHandoff: {
      verificationCommand: "node check-total.mjs 64.80", // (1)
      observedOutput: "ok total=64.80",
      reason: "The recomputed total matches the quote." // (2)
    }
  });
  const passWithBlanks = makeVerifiedHandoff({
    verified: true,
    scoredHandoff: {
      verificationCommand: "node check-total.mjs 64.80",
      observedOutput: " ",
      reason: ""
    }
  });
  const roleOnly = makeVerifiedHandoff({
    verified: false,
    refutation: { role: "price-checker" } // (3)
  });
  const evidenceOnly = makeVerifiedHandoff({
    verified: false,
    refutation: { role: "price-checker", evidence: "expected 64.80, got 69.98" }
  });
  return { pass, passWithBlanks, roleOnly, evidenceOnly };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
