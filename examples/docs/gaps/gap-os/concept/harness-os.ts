// One call composes the runtime's parts: a process is registered in the process table, a command
// check writes a receipt, the promotion ledger records the decision, an artifact is stored by its
// hash, and a society scheduler records a roster. After a reboot on the same directory, each part
// reads its state back.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarnessOs } from "@omega/core";

export async function main() {
  const rootDir = await mkdtemp(join(tmpdir(), "omega-os-"));
  try {
    const os = createHarnessOs({ rootDir }); // (1)
    os.processes.spawn({ id: "fixer", identity: { role: "coder" }, budget: { maxCostUsd: 0.5 } });
    os.processes.start("fixer");
    const check = ["node", "-e", "process.exit(0)"];
    const subject = { kind: "release", id: "web@2.5.0", metadata: { command: check } };
    const contract = os.contracts.createGroundTruthContract({
      subjectKind: "release",
      requiredTrustTier: "strong",
      allowedOracleKinds: ["execution"]
    });
    const receipt = await os.reality.verify({ subject, contract }); // (2)
    const producer = { id: "fixer" };
    const decision = os.promotion.decide({ subject, producer, receipts: [receipt], contract });
    const patch = await os.artifacts!.put("diff --git a/app.js\n", { kind: "file" }); // (3)
    os.society("launch").spawn({ process: { id: "fixer", kind: "agent" }, role: "coder" });
    console.log(`receipt ${receipt.status}, decision ${decision.decision}`);
    console.log(`patch stored as ${patch.sha256?.slice(0, 12)}`);
    os.close();

    const rebooted = createHarnessOs({ rootDir }); // (4)
    const planes = ["processes", "promotions", "artifacts"] as const;
    for (const plane of planes) {
      const { summary } = await rebooted.osStateSources[plane]();
      console.log(`${plane}: ${JSON.stringify(summary)}`);
    }
    console.log(`society ledger: ${rebooted.societyLedger("launch").length} event(s)`);
    rebooted.close();
    return { receipt, decision, patch };
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
