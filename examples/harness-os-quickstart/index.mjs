// Omega Agent Harness OS - end-to-end quickstart AND hard-death crash demo.
//
// Two modes, one script:
//
//  A) No arg  -> throwaway rootDir: run ONE governed loop end to end against
//     reality (boot -> process -> sandbox -> real work -> artifact FS -> verify by
//     execution -> promote on the receipt -> memory to DURABLE -> spend/stop ->
//     receipt chain), then clean up.
//
//  B) rootDir arg -> DURABLE mode. First run SEEDS durable state and leaves a
//     process running. A SECOND run of the same command (a brand-new OS process:
//     real hard death, not a fresh in-process object) REHYDRATES from disk and
//     VERIFIES recovery. Running it twice against the same dir is the crash proof:
//         ROOT=$(mktemp -d)
//         node examples/harness-os-quickstart/index.mjs "$ROOT"   # seed
//         node examples/harness-os-quickstart/index.mjs "$ROOT"   # recover
//
// Every success is receipt-backed; nothing is asserted by opinion. Build first:
//   pnpm --filter @omega/core build

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHarnessOs } from "../../packages/core/dist/harness-os-runtime.js";

const log = (step, detail) => console.log(`  [${step}] ${detail}`);

async function seed(os) {
  console.log("Omega Agent Harness OS - seeding durable state\n");
  log("boot", `runtime up; durable=${os.durable}; planes = ${Object.keys(os.osStateSources).join(", ")}`);

  const proc = os.processes.spawn({ identity: { role: "quickstart", duty: "prove the loop" }, kind: "worker" });
  os.processes.start(proc.ref.id);
  os.processes.recordSpend(proc.ref.id, { costUsd: 0.03, tokens: 256 });
  log("process", `spawned + started ${proc.ref.id} (running, will survive a crash)`);

  const ws = await os.sandbox.createWorkspace({ label: "quickstart" });
  const exec = await os.sandbox.exec(ws, {
    command: "node",
    args: ["-e", "require('fs').writeFileSync('report.txt', 'omega harness os works')"]
  });
  log("exec", `wrote report.txt (exit=${exec.exitCode}, ${exec.durationMs}ms)`);

  const [artifactRef] = await os.sandbox.collectArtifacts(ws, ["report.txt"], os.artifacts);
  log("artifact", `stored ${artifactRef.id}`);

  const scope = os.contracts.createMemoryScopeRef({ id: "quickstart-scope", scope: "session", sessionId: "quickstart" });
  const observed = os.memory.append({
    kind: "observe",
    scope,
    producer: { id: "quickstart-agent", source: "runtime" },
    content: { text: "sandbox produced report.txt", data: { artifactId: artifactRef.id } }
  });
  const receipt = await os.reality.verify({
    subject: {
      kind: "memory",
      id: observed.id,
      metadata: {
        command: ["node", "-e", "process.exit(require('fs').readFileSync('report.txt','utf8').includes('omega harness os works')?0:1)"],
        cwd: ws.rootDir
      }
    },
    contract: os.contracts.createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"] })
  });
  log("verify", `reality receipt ${receipt.id}: status=${receipt.status} tier=${receipt.verifier.trustTier}`);

  const decision = os.promotion.decide({
    subject: { kind: "memory", id: observed.id },
    producer: { id: "quickstart-agent", kind: "agent" },
    receipts: [receipt],
    contract: os.contracts.createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "medium", allowedOracleKinds: ["execution"] })
  });
  os.memory.append({ kind: "promote", scope, producer: { id: "quickstart-agent", source: "runtime" }, targetEventId: observed.id, promotionDecision: decision });
  log("promote", `decision ${decision.id}: ${decision.decision}; memory ${observed.id} -> ${os.memory.effectiveTier(observed.id)}`);

  await os.sandbox.destroyWorkspace(ws);

  const ok = receipt.status === "passed" && decision.decision === "promote" && os.memory.effectiveTier(observed.id) === "durable";
  console.log(`\n${ok ? "SEEDED" : "FAIL"}: durable state written. Re-run the SAME command to prove crash recovery.`);
  return ok ? 0 : 1;
}

async function verifyRecovery(os) {
  console.log("Omega Agent Harness OS - recovering after hard death (fresh OS process)\n");
  log("boot", `runtime up; durable=${os.durable}; rehydrating from disk`);

  const procs = os.processes.listProcesses();
  const running = procs.find((p) => p.status === "running");
  log("processes", `restored ${procs.length}; running=${running?.ref.id ?? "none"} spend=${running ? `$${running.spend.costUsd}/${running.spend.tokens}tok` : "-"}; events=${running ? os.processes.getEvents(running.ref.id).length : 0}`);

  const durableMem = os.memory.list().filter((event) => os.memory.effectiveTier(event.id) === "durable");
  log("memory", `${os.memory.list().length} events, ${durableMem.length} DURABLE`);

  const artifacts = await os.artifacts.list();
  let verified = 0;
  for (const entry of artifacts) {
    const integrity = await os.artifacts.verify({ protocol: "omega-artifact-ref/v0", id: `sha256-${entry.sha256}`, kind: "file", sha256: entry.sha256 });
    if (integrity.status === "verified") verified += 1;
  }
  log("artifacts", `${artifacts.length} on disk, ${verified} verify by hash`);

  const decisions = os.promotion.ledger.list();
  log("promotions", `${decisions.length} decisions replayed from the durable log; last=${decisions.at(-1)?.decision.decision ?? "none"}`);

  // a mutation on the recovered runtime persists too
  if (running) {
    os.processes.stop(running.ref.id);
    log("continue", `stopped recovered process ${running.ref.id} (persisted for the next boot)`);
  }

  const ok = running !== undefined && durableMem.length >= 1 && verified >= 1 && verified === artifacts.length && decisions.length >= 1;
  console.log(`\n${ok ? "RECOVERED" : "FAIL"}: process table, durable memory, artifacts (by hash), and decisions log all survived a hard death.`);
  return ok ? 0 : 1;
}

async function main() {
  const argRoot = process.argv[2];
  const rootDir = argRoot ?? mkdtempSync(path.join(tmpdir(), "omega-harness-os-quickstart-"));
  const os = createHarnessOs({ rootDir });

  let code;
  if (argRoot === undefined) {
    // throwaway single-run demo
    code = await seed(os);
    rmSync(rootDir, { recursive: true, force: true });
  } else if (os.promotion.ledger.size() === 0) {
    // first run against a persistent dir: seed
    code = await seed(os);
  } else {
    // second run against the same dir: recover
    code = await verifyRecovery(os);
  }
  return code;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error("quickstart failed:", error);
    process.exit(1);
  });
