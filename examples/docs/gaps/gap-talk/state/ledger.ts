// Orchestration "Shared state", the society ledger: members post what they found, decided and saw
// fail; later members read it, skip an approach a teammate already proved wrong, and the whole
// ledger survives to the next run as JSON.
import { SocietyLedger } from "@omega/core";

export async function main() {
  const ledger = new SocietyLedger();
  ledger.append({ author: "researcher", kind: "finding", content: "orders table has 4.2M rows" });
  const tried = ledger.append({
    author: "coder", kind: "failure", content: "ALTER TABLE locked orders for 40 s in staging"
  });
  ledger.append({
    author: "coder", kind: "decision", content: "backfill in batches of 10,000",
    refs: [tried.id] // (1)
  });

  const seen = ledger.read({ sinceSeq: 0 }); // (2)
  const skip = ledger.hasFailureMatching((text) => text.includes("ALTER TABLE")); // (3)
  const saved = ledger.serialize(); // (4)
  const nextRun = SocietyLedger.load(saved);
  nextRun.append({ author: "reviewer", kind: "result", content: "batched backfill ran in 6 min" });

  console.log(`entries after e0: ${seen.map((entry) => entry.id).join(", ")}`);
  console.log(`skip the ALTER TABLE approach: ${skip}`);
  console.log(nextRun.digest({ max: 3 })); // (5)
  return { ledger, nextRun, saved };
}

if (process.argv[1] === import.meta.filename) await main();
