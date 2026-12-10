// HarnessOsOptions: an injected clock and id factory, SQLite backends for the process table and the
// promotion ledger, the artifacts toggle, and the options the composition root refuses.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessOsError, createHarnessOs } from "@omega/core";

export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-os-options-"));
  let next = 0;
  try {
    const os = createHarnessOs({
      rootDir,
      now: () => Date.parse("2026-09-27T09:00:00Z"), // (1)
      newId: (prefix) => `${prefix}_${++next}`,
      processKernel: { sqliteSnapshotPath: join(rootDir, "os.sqlite") }, // (2)
      promotion: { sqliteLedgerPath: join(rootDir, "os.sqlite") },
      planes: { artifacts: false } // (3)
    });
    const spawned = os.processes.spawn({ identity: { role: "reviewer" } });
    const subject = { kind: "release", id: "web@1", metadata: { command: ["node", "-e", "0"] } };
    const contract = os.contracts.createGroundTruthContract({
      subjectKind: "release",
      requiredTrustTier: "strong",
      allowedOracleKinds: ["execution"]
    });
    const receipt = await os.reality.verify({ subject, contract });
    const producer = { id: "agent:fixer" };
    const decision = os.promotion.decide({ subject, producer, receipts: [receipt], contract });
    const result = {
      receiptId: receipt.id,
      createdAt: spawned.createdAt,
      decision: decision.decision,
      artifacts: os.artifacts === undefined ? "off" : "on",
      durable: os.durable,
      files: (await readdir(rootDir)).filter((name) => !/-(?:shm|wal)$/.test(name)).sort()
    };
    os.close();
    const refused: string[] = [];
    for (const options of [
      { rootDir: " " },
      { promotion: { sqliteLedgerPath: "ledger.sqlite" } }, // (4)
      { rootDir, processKernel: { sqliteSnapshotPath: "a.sqlite", postgresSnapshotStore: {} } }
    ]) {
      try {
        createHarnessOs(options).close();
      } catch (error) {
        if (error instanceof HarnessOsError) refused.push(`${error.code}: ${error.message}`);
      }
    }
    return { ...result, refused };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  const { refused, ...rest } = await main();
  console.log(JSON.stringify(rest));
  for (const line of refused) console.log(line);
}
