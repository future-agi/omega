// Worker runtimes, keyless: a real worker process asks a question, the runtime writes the answer
// to its control file while it runs, and the session is scored and admitted. A worker that fails
// its trial is not admitted.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  LocalSandbox,
  createOmegaWorkerRuntimeAdmission,
  createOmegaWorkerRuntimeContract,
  evaluateOmegaWorkerRuntimeSession,
  runOmegaWorkerRuntimeSession
} from "@omega/core";
import { ASKING_CODER } from "./asking-coder.ts";
import { CODER } from "./coder.ts";
import { main } from "./runtime.ts";

export const EXPECTED = [
  "events: question, result",
  "answered: Keep total(items) as it is; add no parameters.",
  "worker said: discount added; keep total(items) as it is",
  "eval: passed, score 1.000",
  "admission: passed, ready true",
  "  contract_session_lineage: passed",
  "  session_eval_lineage: passed",
  "  session_eval_status: passed",
  "  delegated_adapter_lowering: passed",
  "  admission_evidence_chain: passed",
  "adapter: worker-adapter-asking-coder (terminal_worker, implementer)"
];

test("the worker's question is answered while it runs, and the runtime is admitted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { session, admission, contract } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(ASKING_CODER.includes("OMEGA_WORKER_CONTROL_FILE"), true);
  assert.equal(session.controlFilePath, ".omega/worker-control/trial-1.jsonl", "the default control file");
  assert.equal(contract.taskDelivery, "stdin", "the task goes to stdin by default");
  assert.deepEqual(contract.eventPrefixes, ["OMEGA_TURN", "OMEGA_EVENT"]);
  assert.equal(admission.delegatedAdapterManifest.command, process.execPath);
});

test("a worker that fails its trial is not admitted", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-worker-runtime-fail-")));
  const contract = createOmegaWorkerRuntimeContract({ runtimeId: "coder", command: process.execPath, args: ["-e", CODER] });
  const session = await runOmegaWorkerRuntimeSession(contract, {
    task: "Rewrite everything.",
    sandbox: new LocalSandbox({ mode: "local", root, inheritEnv: false })
  });
  const evaluation = evaluateOmegaWorkerRuntimeSession(session);
  const admission = createOmegaWorkerRuntimeAdmission({ contract, session, evaluation });
  assert.equal(session.status, "failed");
  assert.equal(evaluation.status, "failed");
  assert.ok(evaluation.findings.some((finding) => finding.id === "worker_runtime_session_not_succeeded"));
  assert.equal(admission.ready, false);
  assert.equal(admission.gates.find((gate) => gate.id === "session_eval_status")?.status, "failed");
});
