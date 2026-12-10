// Promotion with rollback on a SQLite ledger: a command oracle runs the release's check, the
// promotion API records the decision, a later incident rolls it back with a new, linked decision,
// and a ledger reopened from SQLite still reads the pair and verifies its hash chain.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PromotionRollbackError,
  createCommandOracle,
  createGroundTruthContract,
  createHarnessOsPromotionApi,
  createPromotionLedger,
  createPromotionLedgerSqliteStore,
  createRealityHarness,
  readEffectivePromotionStatus
} from "@omega/core";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-promotion-"));
  await writeFile(join(dir, "check.mjs"), "process.exit(1 + 1 === 2 ? 0 : 1);\n");
  const subject = { kind: "release", id: "support-bot@2.5.0" };
  const oracle = createCommandOracle({
    commandOf: () => ({ command: ["node", "check.mjs"], cwd: dir })
  });
  const contract = createGroundTruthContract({
    subjectKind: "release",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"]
  });
  const reality = createRealityHarness({ oracles: [oracle] });
  const receipt = await reality.verify({ subject, contract }); // (1)
  console.log(`receipt: ${receipt.status} from ${receipt.verifier.id}`);

  const databasePath = join(dir, "promotions.sqlite");
  const openLedger = () =>
    createPromotionLedger(() => new Date().toISOString(), {
      entryStore: createPromotionLedgerSqliteStore({ databasePath }) // (2)
    });
  const ledger = openLedger();
  try {
    const promotion = createHarnessOsPromotionApi({ ledger });
    const producer = { id: "agent:release-bot" };
    const promoted = promotion.decide({ subject, producer, receipts: [receipt], contract });
    console.log(`decide: ${promoted.decision}`);
    const rollback = promotion.rollback(promoted.id, {
      reason: "error rate doubled",
      actor: "user:ana" // (3)
    });
    console.log(`rollback: ${rollback.decision}, links ${rollback.rollbackRef === promoted.id}`);
    try {
      promotion.rollback(promoted.id, { reason: "again", actor: "user:bo" });
    } catch (error) {
      if (!(error instanceof PromotionRollbackError)) throw error;
      console.log(`second rollback: ${error.code}`); // (4)
    }
    ledger.close?.();

    const reopened = openLedger(); // (5)
    const status = readEffectivePromotionStatus(reopened.list(), promoted.id);
    console.log(`reopened: ${reopened.size()} entries, rolled back by ${status?.rollback?.actor}`);
    console.log(`hash chain: ${reopened.verifyChain().valid ? "intact" : "broken"}`);
    reopened.close?.();
    return { receipt, promoted, rollback, status };
  } finally {
    ledger.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
