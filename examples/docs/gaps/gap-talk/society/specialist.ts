// Orchestration "Society formation and evolution", specialists: a specialist spawned for one duty
// is kept as reusable only when its duty checks pass when they are run; a spec with no checks is
// refused; retiring it adds a rollback decision to the ledger and never edits the admission.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  InMemorySpecialistRegistry, admitSpecialist, createPromotionLedger, retireSpecialist,
  type ExecutePort, type SpecialistRecord
} from "@omega/core";

export async function main() {
  const run = promisify(execFile);
  const execute: ExecutePort = async (script) => { // (1)
    try {
      const { stdout, stderr } = await run("node", ["-e", script]);
      return { exitCode: 0, stdout, stderr, timedOut: false };
    } catch (error) {
      const exitCode = (error as { code?: number }).code ?? 1;
      return { exitCode, stdout: "", stderr: "", timedOut: false };
    }
  };
  const ledger = createPromotionLedger(() => "2026-09-27T12:00:00.000Z");
  const registry = new InMemorySpecialistRegistry();
  const deps = { ledger, execute, registry, nowIso: () => "2026-09-27T12:00:00.000Z" };

  const triage: SpecialistRecord = {
    id: "refund-triage", role: "refund-triage", duty: "route refund tickets to the right queue",
    spawnedByAgentId: "support-lead", memoryView: "scope:project/refunds",
    toolGrants: ["read_ticket", "route_ticket"],
    proofChecks: [ // (2)
      { id: "routes-chargebacks", command: "process.exit('charge'.length === 6 ? 0 : 1)" },
      { id: "routes-duplicates", command: "process.exit([1, 1].length === 2 ? 0 : 1)" }
    ],
    lineage: { parentAgentId: "support-lead", spawnReason: "repeated misrouted refunds" }
  };
  const admitted = await admitSpecialist(triage, deps);
  const guesser = { ...triage, id: "refund-guesser", proofChecks: [] };
  const unproven = await admitSpecialist(guesser, deps);
  const retired = await retireSpecialist("refund-triage", // (3)
    { reason: "refund queue merged into billing", actor: "ops" }, deps);
  const again = await retireSpecialist("refund-triage", { reason: "again", actor: "ops" }, deps);

  console.log(`refund-triage: ${admitted.reason}`);
  console.log(`refund-guesser: ${unproven.reason}`);
  console.log(`retire: ${retired.reason}; retire again: ${again.reason}`);
  const decisions = ledger.list().map(({ decision }) =>
    `${decision.decision} ${decision.subject.id}${decision.rollbackRef ? " (rollback)" : ""}`);
  console.log(`ledger: ${decisions.join(", ")}`);
  return { admitted, unproven, retired, again, registry, ledger };
}

if (process.argv[1] === import.meta.filename) await main();
