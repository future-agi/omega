// PromotionLedgerOptions: keep every promotion decision, refusals included, in a hash-chained
// ledger: in memory, in a JSONL file, or in a store of your own.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createGroundTruthReceipt,
  createPromotionLedger,
  decidePromotion,
  verifyPromotionChain,
  type PromotionLedgerEntry
} from "@omega/core";

const subject = { kind: "release", id: "support-bot@2.1.0" };
const receipt = createGroundTruthReceipt({
  subject,
  verifier: { id: "ci-runner", kind: "execution", trustTier: "strong", independent: true },
  checks: [{ id: "release-suite", status: "passed", assertions: ["the release suite exits 0"] }]
});

export function main(dir = mkdtempSync(join(tmpdir(), "omega-ledger-"))) {
  const clock = () => "2026-09-24T10:10:00.000Z";
  const filePath = join(dir, "promotions.jsonl");
  const ledger = createPromotionLedger(clock, { filePath }); // (1)
  ledger.record(decidePromotion({ subject, producer: { id: "dev-alice" }, receipts: [receipt] }));
  ledger.record(decidePromotion({ subject, producer: { id: "dev-alice" }, receipts: [] }));

  const reopened = createPromotionLedger(clock, { filePath }); // (2)
  const inMemory = createPromotionLedger(clock); // (3)

  const saved: PromotionLedgerEntry[] = []; // (4)
  const custom = createPromotionLedger(clock, {
    entryStore: { load: () => saved, append: (entry) => void saved.push(entry) }
  });
  custom.record(decidePromotion({ subject, producer: { id: "dev-alice" }, receipts: [receipt] }));

  const lines = readFileSync(filePath, "utf8").trim().split("\n");
  const edited = JSON.parse(lines[1]!) as PromotionLedgerEntry;
  const forged = { ...edited, decision: { ...edited.decision, decision: "promote" as const } };
  writeFileSync(filePath, `${[lines[0], JSON.stringify(forged)].join("\n")}\n`); // (5)
  return {
    reopenedSize: reopened.size(),
    inMemorySize: inMemory.size(),
    customSaved: saved.length,
    afterEdit: ledger.verifyChain(),
    offline: verifyPromotionChain(custom.list()) // (6)
  };
}

if (process.argv[1] === import.meta.filename) {
  const dir = mkdtempSync(join(tmpdir(), "omega-ledger-"));
  try {
    main(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
