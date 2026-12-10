import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileOmegaWorkerRuntimeAdmissionStore,
  InMemoryOmegaWorkerRuntimeAdmissionStore,
  LocalSandbox,
  createOmegaWorkerRuntimeAdmission,
  createOmegaWorkerRuntimeAdmissionRecord,
  createOmegaWorkerRuntimeContract,
  evaluateOmegaWorkerRuntimeSession,
  filterOmegaWorkerRuntimeAdmissionRecords,
  runOmegaWorkerRuntimeSession
} from "./index.js";

describe("worker runtime admission store", () => {
  it("persists admitted runtime engines with readiness, role, and capability filters", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-admission-store-"));
    try {
      const admission = await createReadyAdmission(root, "runtime:admission-implementer", "runtime-admission-session");
      const store = new InMemoryOmegaWorkerRuntimeAdmissionStore();
      const record = await store.save({
        id: "runtime-admission-record",
        admission,
        source: "unit",
        tags: ["primary"]
      });

      expect(record).toMatchObject({
        id: "runtime-admission-record",
        admissionId: "runtime:admission-implementer-admission",
        runtimeId: "runtime:admission-implementer",
        adapterId: "worker-adapter-runtime:admission-implementer",
        status: "passed",
        ready: true,
        source: "unit",
        tags: expect.arrayContaining(["worker-runtime-admission", "ready", "implementer", "code_edit", "primary"]),
        summary: expect.objectContaining({
          ready: true,
          evalScore: 1,
          failedGates: 0
        })
      });
      await expect(store.save({ id: "runtime-admission-record", admission, source: "unit", tags: ["primary"] }))
        .resolves.toMatchObject({ id: "runtime-admission-record", fingerprint: record.fingerprint });
      await expect(store.list({ ready: true, role: "implementer" })).resolves.toEqual([
        expect.objectContaining({ id: "runtime-admission-record" })
      ]);
      await expect(store.list({ status: "passed", capability: "code_edit" })).resolves.toEqual([
        expect.objectContaining({ id: "runtime-admission-record" })
      ]);
      expect(filterOmegaWorkerRuntimeAdmissionRecords([record], {
        runtimeId: "runtime:admission-implementer",
        tag: "primary"
      })).toEqual([expect.objectContaining({ id: "runtime-admission-record" })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("indexes collaborative runtime admissions by control-answer readiness", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-admission-control-store-"));
    try {
      const controlReadyAdmission = await createControlReadyAdmission(root, "runtime:admission-control-ready", "runtime-admission-control-session");
      const plainAdmission = await createReadyAdmission(root, "runtime:admission-plain", "runtime-admission-plain-session");
      const store = new InMemoryOmegaWorkerRuntimeAdmissionStore();
      const controlRecord = await store.save({
        id: "runtime-admission-control-record",
        admission: controlReadyAdmission,
        source: "unit",
        tags: ["interactive"]
      });
      await store.save({
        id: "runtime-admission-plain-record",
        admission: plainAdmission,
        source: "unit"
      });

      expect(controlRecord).toMatchObject({
        id: "runtime-admission-control-record",
        tags: expect.arrayContaining(["control-ready", "interactive"]),
        summary: expect.objectContaining({
          questionEvents: 1,
          controlAnswers: 1,
          answeredQuestionRate: 1,
          controlReady: true
        })
      });
      await expect(store.list({ ready: true, controlReady: true })).resolves.toEqual([
        expect.objectContaining({ id: "runtime-admission-control-record" })
      ]);
      await expect(store.list({ minControlAnswers: 1 })).resolves.toEqual([
        expect.objectContaining({ id: "runtime-admission-control-record" })
      ]);
      await expect(store.list({ controlReady: false })).resolves.toEqual([
        expect.objectContaining({ id: "runtime-admission-plain-record" })
      ]);
      expect(filterOmegaWorkerRuntimeAdmissionRecords([controlRecord], {
        controlReady: true,
        minControlAnswers: 1
      })).toEqual([expect.objectContaining({ id: "runtime-admission-control-record" })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("round-trips admission records through the file store and rejects identity conflicts", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-admission-file-"));
    try {
      const storePath = path.join(root, "worker-runtime-admissions.json");
      const admission = await createReadyAdmission(root, "runtime:admission-file", "runtime-admission-file-session");
      const store = new FileOmegaWorkerRuntimeAdmissionStore(storePath);
      const record = await store.save({ id: "runtime-admission-file-record", admission, source: "unit" });

      await expect(store.get("runtime-admission-file-record")).resolves.toMatchObject({
        admissionId: "runtime:admission-file-admission",
        fingerprint: record.fingerprint
      });
      const reloaded = new FileOmegaWorkerRuntimeAdmissionStore(storePath);
      await expect(reloaded.list({ source: "unit", ready: true })).resolves.toEqual([
        expect.objectContaining({ id: "runtime-admission-file-record" })
      ]);

      const conflicting = createOmegaWorkerRuntimeAdmission({
        admissionId: admission.admissionId,
        generatedAt: "2026-06-02T00:00:00.000Z",
        contract: admission.contract,
        session: admission.session,
        evaluation: admission.evaluation,
        metadata: { variant: "conflict" }
      });
      await expect(reloaded.save({ id: "runtime-admission-file-record", admission: conflicting, source: "unit" }))
        .rejects.toThrow(/identity conflict/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("creates normalized records directly for CLI wrappers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-worker-runtime-admission-record-"));
    try {
      const admission = await createReadyAdmission(root, "runtime:admission-wrapper", "runtime-admission-wrapper-session");
      const record = createOmegaWorkerRuntimeAdmissionRecord({
        admission,
        source: "cli",
        tags: ["wrapper"],
        createdAt: "2026-06-02T00:01:00.000Z"
      });

      expect(record).toMatchObject({
        runtimeId: "runtime:admission-wrapper",
        ready: true,
        source: "cli",
        tags: expect.arrayContaining(["worker-runtime-admission", "wrapper"]),
        summary: expect.objectContaining({
          adapterId: "worker-adapter-runtime:admission-wrapper",
          taskDelivery: "args"
        })
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function createReadyAdmission(root: string, runtimeId: string, sessionId: string) {
  const contract = createOmegaWorkerRuntimeContract({
    runtimeId,
    createdAt: "2026-06-02T00:00:00.000Z",
    name: "Admission Store Worker",
    command: process.execPath,
    args: [
      "-e",
      [
        "const task=process.argv.slice(1).join(' ');",
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'progress',content:'task '+task,evidenceRefs:['proof:admission-progress']}));",
        "console.log('OMEGA_EVENT '+JSON.stringify({kind:'artifact',content:{path:'dist/admission-result.txt'},artifactRefs:['artifact:admission-result']}));",
        "console.log('OMEGA_EVENT '+JSON.stringify({kind:'result',content:'done',evidenceRefs:['proof:admission-result']}));"
      ].join("")
    ],
    taskDelivery: "args",
    capabilityRefs: ["code_edit", "test_execution", "shell"]
  });
  const session = await runOmegaWorkerRuntimeSession(contract, {
    task: "prove worker runtime admission",
    sandbox: new LocalSandbox(root),
    sessionId,
    evidenceRefs: ["proof:admission-session"]
  });
  const evaluation = evaluateOmegaWorkerRuntimeSession(session, {
    evalId: `${runtimeId}-eval`,
    minimumScore: 0.9
  });
  return createOmegaWorkerRuntimeAdmission({
    admissionId: `${runtimeId}-admission`,
    generatedAt: "2026-06-02T00:00:10.000Z",
    contract,
    session,
    evaluation
  });
}

async function createControlReadyAdmission(root: string, runtimeId: string, sessionId: string) {
  const controlFilePath = `.omega/worker-control/${sessionId}.jsonl`;
  const contract = createOmegaWorkerRuntimeContract({
    runtimeId,
    createdAt: "2026-06-02T00:02:00.000Z",
    name: "Control Ready Admission Worker",
    command: process.execPath,
    args: [
      "-e",
      [
        "const fs=require('fs');",
        "const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));",
        "process.stdin.on('data', () => {});",
        "process.stdin.on('end', async () => {",
        "const control=process.env.OMEGA_WORKER_CONTROL_FILE;",
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'question',content:'Need route?',evidenceRefs:['proof:control-question']}));",
        "let answer='';",
        "for(let i=0;i<80;i++){",
        "if(control && fs.existsSync(control)){",
        "const text=fs.readFileSync(control,'utf8').trim();",
        "if(text){ const lines=text.split(/\\r?\\n/).filter(Boolean); answer=JSON.parse(lines[lines.length-1]).content; break; }",
        "}",
        "await sleep(25);",
        "}",
        "console.log('OMEGA_TURN '+JSON.stringify({kind:'result',content:'answer '+answer,evidenceRefs:['proof:control-result']}));",
        "});"
      ].join("")
    ],
    taskDelivery: "stdin",
    capabilityRefs: ["code_edit", "test_execution", "shell"]
  });
  const session = await runOmegaWorkerRuntimeSession(contract, {
    task: "prove control-ready admission",
    sandbox: new LocalSandbox(root),
    sessionId,
    controlFilePath,
    supervisorAnswers: [
      {
        content: "route-alpha",
        evidenceRefs: ["proof:supervisor-answer"]
      }
    ],
    evidenceRefs: ["proof:control-session"]
  });
  const evaluation = evaluateOmegaWorkerRuntimeSession(session, {
    evalId: `${runtimeId}-eval`,
    minimumScore: 0.9,
    requireControlAnswer: true,
    requireAnsweredQuestions: true
  });
  return createOmegaWorkerRuntimeAdmission({
    admissionId: `${runtimeId}-admission`,
    generatedAt: "2026-06-02T00:02:10.000Z",
    contract,
    session,
    evaluation
  });
}
