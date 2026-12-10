// Delegated work, worker runtimes: describe a worker process once as a contract, run it on a task,
// answer the question it asks while it runs, score the session, and admit the runtime only when
// every admission gate passes. The admission lowers the contract into an adapter manifest that
// mailbox workers and worker pools use.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalSandbox,
  createOmegaWorkerRuntimeAdmission,
  createOmegaWorkerRuntimeContract,
  evaluateOmegaWorkerRuntimeSession,
  runOmegaWorkerRuntimeSession
} from "@omega/core";
import { ASKING_CODER } from "./asking-coder.ts";

export async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-worker-runtime-")));
  const contract = createOmegaWorkerRuntimeContract({
    runtimeId: "asking-coder",
    name: "Coder that asks first",
    command: process.execPath,
    args: ["-e", ASKING_CODER], // (1)
    capabilityRefs: ["code_edit", "test_execution"]
  });
  const session = await runOmegaWorkerRuntimeSession(contract, {
    task: "Add a bulk discount to total().",
    sandbox: new LocalSandbox({ mode: "local", root, inheritEnv: false }),
    sessionId: "trial-1",
    supervisorAnswers: [{ content: "Keep total(items) as it is; add no parameters." }] // (2)
  });
  const evaluation = evaluateOmegaWorkerRuntimeSession(session, { requireAnsweredQuestions: true });
  const admission = createOmegaWorkerRuntimeAdmission({ contract, session, evaluation }); // (3)

  console.log(`events: ${session.events.map((event) => event.kind).join(", ")}`);
  console.log(`answered: ${session.controlRecords.map((record) => record.content).join("")}`);
  console.log(`worker said: ${session.events.at(-1)?.content}`);
  console.log(`eval: ${evaluation.status}, score ${evaluation.score.toFixed(3)}`);
  console.log(`admission: ${admission.status}, ready ${admission.ready}`);
  for (const gate of admission.gates) console.log(`  ${gate.id}: ${gate.status}`);
  const adapter = admission.delegatedAdapterManifest;
  console.log(`adapter: ${adapter.adapterId} (${adapter.runtimeKind}, ${adapter.roles})`);
  return { contract, session, evaluation, admission };
}

if (process.argv[1] === import.meta.filename) await main();
