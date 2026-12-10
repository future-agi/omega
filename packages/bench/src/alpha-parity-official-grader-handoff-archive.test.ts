import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sha256TerminalBenchAlphaParityArchive } from "./alpha-parity-receipt-archive.js";
import {
  TERMINAL_BENCH_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL,
  TERMINAL_BENCH_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
  type TerminalBenchAlphaParityOfficialGraderHandoffArchive,
  validateTerminalBenchAlphaParityOfficialGraderHandoffArchive,
} from "./alpha-parity-official-grader-handoff-archive.js";

const TASK_ID = "configure-git-webserver";
const TASK_BINDING_SHA256 = "c".repeat(64);
const RUN_ID = "code-worker-run-1";
const CONTAINER_ID = "a".repeat(64);
const IMAGE_ID = `sha256:${"b".repeat(64)}`;

type Archive = TerminalBenchAlphaParityOfficialGraderHandoffArchive;
type Runtime = Archive["officialGrader"]["runtime"];
type DeepMutable<T> = T extends object
  ? { -readonly [Key in keyof T]: DeepMutable<T[Key]> }
  : T;

describe("official grader handoff archive", () => {
  it("accepts the exact agent-harness archival schema", () => {
    const archive = validArchive();

    const validated = validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(
      archive,
      {
        expectedCodeWorkerRunId: RUN_ID,
        expectedReleaseTask: {
          taskId: TASK_ID,
          taskBindingSha256: TASK_BINDING_SHA256,
        },
      },
    );

    expect(validated.archive).toBe(archive);
    expect(validated.archiveSha256).toBe(
      sha256TerminalBenchAlphaParityArchive(archive),
    );
  });

  it("rejects a forged handoff fingerprint", () => {
    const archive = mutableArchive();
    archive.handoffFingerprint = "f".repeat(64);

    expect(() =>
      validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(archive),
    ).toThrow(/handoff fingerprint does not match its body/i);
  });

  it.each([
    [
      "task id",
      { taskId: "different-task", taskBindingSha256: TASK_BINDING_SHA256 },
    ],
    [
      "task binding",
      { taskId: TASK_ID, taskBindingSha256: "f".repeat(64) },
    ],
  ])("rejects an expected release %s mismatch", (_label, expectedReleaseTask) => {
    expect(() =>
      validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(
        validArchive(),
        { expectedReleaseTask },
      ),
    ).toThrow(/release binding is invalid/i);
  });

  it("rejects a code-worker run identity mismatch", () => {
    expect(() =>
      validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(
        validArchive(),
        { expectedCodeWorkerRunId: "different-code-worker-run" },
      ),
    ).toThrow(/handoff run is invalid/i);
  });

  it("rejects a run task that differs from the release task", () => {
    const archive = mutableArchive();
    archive.run.taskId = "different-task";
    resignHandoff(archive);

    expect(() =>
      validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(archive),
    ).toThrow(/handoff run is invalid/i);
  });

  it.each([
    ["status", { status: "completed" }],
    ["authority", { authority: "untrusted_grader" }],
    ["verification status", { executedVerificationStatus: "verified" }],
    ["capability", { capability: "shared_source_dependencies" }],
  ])("rejects a non-exact deferral %s", (_label, mutation) => {
    const archive = mutableArchive();
    Object.assign(archive.deferral, mutation);
    resignHandoff(archive);

    expect(() =>
      validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(archive),
    ).toThrow(/handoff deferral is invalid/i);
  });

  it.each([
    ["task id", { taskId: "different-task" }],
    ["task binding", { taskBindingSha256: "f".repeat(64) }],
  ])("rejects a nested Harbor runtime %s mismatch", (_label, mutation) => {
    const archive = mutableArchive();
    Object.assign(archive.officialGrader.runtime, mutation);
    bindRuntime(archive.officialGrader.runtime);
    resignHandoff(archive);

    expect(() =>
      validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(archive),
    ).toThrow(/handoff runtime is invalid/i);
  });

  it("rejects a forged nested Harbor runtime binding", () => {
    const archive = mutableArchive();
    archive.officialGrader.runtime.runtimeBindingSha256 = "f".repeat(64);
    resignHandoff(archive);

    expect(() =>
      validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(archive),
    ).toThrow(/runtime binding is invalid/i);
  });

  it.each(["root", "nested runtime"])("rejects extra keys at the %s", (level) => {
    const archive = mutableArchive();
    const target = level === "root"
      ? archive
      : archive.officialGrader.runtime;
    Object.assign(target, { unexpected: true });

    expect(() =>
      validateTerminalBenchAlphaParityOfficialGraderHandoffArchive(archive),
    ).toThrow(/unexpected record shape/i);
  });
});

function validArchive(): Archive {
  const runtimeWithoutBinding: Omit<Runtime, "runtimeBindingSha256"> = {
    protocol: TERMINAL_BENCH_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
    trialName: "tb21-stage1-t-00001",
    taskId: TASK_ID,
    taskBindingSha256: TASK_BINDING_SHA256,
    containerId: CONTAINER_ID,
    containerName: "tb-main",
    imageId: IMAGE_ID,
    composeProject: "omega-terminal-bench",
    composeService: "main",
    networkMode: "bridge",
    dockerExecutableSha256: "e".repeat(64),
  };
  const runtime: Runtime = {
    ...runtimeWithoutBinding,
    runtimeBindingSha256: runtimeBinding(runtimeWithoutBinding),
  };
  const body: Omit<Archive, "handoffFingerprint"> = {
    protocol: TERMINAL_BENCH_ALPHA_PARITY_OFFICIAL_GRADER_HANDOFF_PROTOCOL,
    release: {
      protocol: "omega-alpha-parity-release-attempt/v1",
      target: "terminal-bench-v2",
      attemptId: "release-attempt-1",
      taskId: TASK_ID,
      taskBindingSha256: TASK_BINDING_SHA256,
    },
    composition: {
      protocol: "omega-alpha-runtime-composition-reference/v1",
      profileId: "alpha-parity-v1",
      compositionFingerprint: "d".repeat(64),
      executedVerification: {
        isolationUnavailable: "block",
        verifierImplementationId: "omega-isolated-verifier-v1",
      },
    },
    run: {
      runId: RUN_ID,
      taskId: TASK_ID,
      taskAttemptId: "task-attempt-1",
      startedAtMs: 1_700_000_000_000,
      endedAtMs: 1_700_000_001_000,
      outcome: "completed",
    },
    deferral: {
      status: "deferred_to_official_grader",
      authority: "terminal_bench_official_grader_exact_task_runtime/v1",
      executedVerificationStatus: "not-run",
      capability: "isolated_source_dependencies",
    },
    officialGrader: {
      authority: "harbor_terminal_bench_official_grader",
      status: "pending",
      runtime,
    },
  };
  return {
    ...body,
    handoffFingerprint: sha256TerminalBenchAlphaParityArchive(body),
  };
}

function mutableArchive(): DeepMutable<Archive> {
  return structuredClone(validArchive()) as DeepMutable<Archive>;
}

function bindRuntime(runtime: DeepMutable<Runtime>): void {
  runtime.runtimeBindingSha256 = runtimeBinding(runtime);
}

function runtimeBinding(
  runtime: Omit<Runtime, "runtimeBindingSha256"> | DeepMutable<Runtime>,
): string {
  return createHash("sha256").update([
    TERMINAL_BENCH_OFFICIAL_HARBOR_RUNTIME_PROTOCOL,
    runtime.trialName,
    runtime.taskId,
    runtime.taskBindingSha256,
    runtime.containerId,
    runtime.containerName,
    runtime.imageId,
    runtime.composeProject,
    runtime.composeService,
    runtime.networkMode,
    runtime.dockerExecutableSha256,
  ].join("\0"), "utf8").digest("hex");
}

function resignHandoff(archive: DeepMutable<Archive>): void {
  const {
    handoffFingerprint: _handoffFingerprint,
    ...body
  } = archive;
  archive.handoffFingerprint = sha256TerminalBenchAlphaParityArchive(body);
}
