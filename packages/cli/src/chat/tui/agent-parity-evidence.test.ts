import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAlphaParityReleaseAttempt,
  createAlphaParityReleaseRecorder,
  createAlphaParityRuntimeComposition,
  type AgentTaskResult,
} from "@omega/agent-harness/agent";
import type { ModelProvider, ModelRequest } from "@omega/core";
import {
  writeTuiAgentParityEvidence,
  writeTuiAgentParityEvidenceResult,
  type TuiAgentParityRuntimeIdentity,
} from "./agent-parity-evidence.js";
import {
  TuiReleaseRuntimeObservationLedger,
  instrumentTuiReleaseProviderOperations,
  type TuiConfiguredProviderRoute,
  type TuiReleaseRuntimeObservation,
} from "./release-runtime-observation.js";

const { execFileSyncMock, observedExecutionAcceptances } = vi.hoisted(() => ({
  execFileSyncMock: vi.fn(),
  observedExecutionAcceptances: new WeakMap<object, unknown>(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: execFileSyncMock,
}));

vi.mock("@omega/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/core")>()),
  getObservedExecutedSpecAcceptance: (output: object) => observedExecutionAcceptances.get(output),
}));

const RELEASE_IMAGE_ID = `sha256:${"b".repeat(64)}`;
const RELEASE_CONTAINER_ID = "c".repeat(64);
const testRoots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  execFileSyncMock.mockReset();
  for (const root of testRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function directoryIdentity(directory: string): {
  readonly dev: string;
  readonly ino: string;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
} {
  const metadata = lstatSync(directory);
  return {
    dev: String(metadata.dev),
    ino: String(metadata.ino),
    uid: metadata.uid,
    gid: metadata.gid,
    mode: metadata.mode & 0o7777,
  };
}

function installReleaseRecorderEnvironment(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-tui-issued-attestation-")));
  testRoots.push(root);
  const runDir = path.join(root, "campaign");
  const privateDir = path.join(runDir, ".private");
  const privateBin = path.join(privateDir, "process-environment", "bin");
  mkdirSync(privateBin, { recursive: true, mode: 0o700 });
  for (const directory of [root, runDir, privateDir]) chmodSync(directory, 0o700);
  const docker = path.join(privateBin, "docker");
  const dockerBytes = Buffer.from("#!/bin/sh\nexit 0\n", "utf8");
  writeFileSync(docker, dockerBytes, { mode: 0o500 });
  chmodSync(docker, 0o500);
  const dockerSha256 = createHash("sha256").update(dockerBytes).digest("hex");
  const dockerfileSha256 = "d".repeat(64);
  const taskId = "terminal-bench-2-1-issued-attestation-test";
  const taskBindingSha256 = "e".repeat(64);
  const environment = {
    PATH: privateBin,
    OMEGA_TERMINAL_BENCH_RELEASE_OUTPUT_BOUNDARY: JSON.stringify({
      kind: "omega-terminal-bench-release-output-boundary/v1",
      releaseRoot: root,
      runDir,
      privateDir,
      rootIdentity: directoryIdentity(root),
      runIdentity: directoryIdentity(runDir),
      privateIdentity: directoryIdentity(privateDir),
    }),
    TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
    TUI_SIM_RELEASE_TASK_ID: taskId,
    TUI_SIM_RELEASE_TASK_BINDING_SHA256: taskBindingSha256,
    OMEGA_TUI_SIM_HARD_ISOLATION: "1",
    OMEGA_TUI_SIM_SANDBOX_IMAGE: RELEASE_IMAGE_ID,
    OMEGA_TUI_SIM_SANDBOX_IMAGE_ID: RELEASE_IMAGE_ID,
    TUI_SIM_RELEASE_MODEL_SANDBOX_IMAGE_ID: RELEASE_IMAGE_ID,
    TUI_SIM_RELEASE_MODEL_SANDBOX_DOCKERFILE_SHA256: dockerfileSha256,
    OMEGA_TUI_SIM_SANDBOX_DOCKERFILE_SHA256: dockerfileSha256,
    TUI_SIM_RELEASE_DOCKER_BIN: docker,
    TUI_SIM_RELEASE_DOCKER_BIN_SHA256: dockerSha256,
  };
  for (const [name, value] of Object.entries(environment)) vi.stubEnv(name, value);
  execFileSyncMock.mockReturnValue(JSON.stringify({
    Id: RELEASE_IMAGE_ID,
    Architecture: "amd64",
    Config: { Labels: {
      "org.opencontainers.image.omega.model-sandbox.dockerfile-sha256": dockerfileSha256,
      "org.opencontainers.image.omega.model-sandbox.platform": "linux/amd64",
    } },
  }));
  return privateDir;
}

async function issuedExecutionAttestationEvidence(
  emptyRequirementEvidence = false,
  options: {
    readonly includeOrganOperation?: boolean;
    readonly bindMainTurn?: boolean;
  } = {},
): Promise<{
  readonly result: Pick<
    AgentTaskResult,
    "status" | "alphaParityReceipt" | "alphaParityExecutionAttestation"
  >;
  readonly observation: TuiReleaseRuntimeObservation;
  readonly privateDir: string;
}> {
  const privateDir = installReleaseRecorderEnvironment();
  const releaseAttempt = createAlphaParityReleaseAttempt("terminal-bench-v2");
  const recorder = createAlphaParityReleaseRecorder({
    releaseAttempt,
    composition: createAlphaParityRuntimeComposition().reference,
  });
  const configured = route();
  let now = 10;
  const ledger = new TuiReleaseRuntimeObservationLedger({
    route: () => configured,
    mainAgentId: "test",
    testOnly: false,
    monotonicNowMs: () => now,
    releaseAttempt,
  });
  ledger.beginBenchmarkTrial();
  const runtimeRun = ledger.beginRuntimeRun();
  const provider = instrumentTuiReleaseProviderOperations({
    id: configured.providerId,
    supports: ["text"],
    async generate() {
      now += 24;
      return { content: "paid output" };
    },
  }, ledger);
  await provider.generate(request());
  if (options.bindMainTurn !== false) ledger.recordCompletedModelTurn(runtimeRun, 0);
  if (options.includeOrganOperation === true) {
    await provider.generate(request("harness-metacognition"));
  }

  const runOutput = Object.freeze({
    id: "issued-attestation-runtime-run",
    traceId: "issued-attestation-runtime-trace",
    content: "completed",
  });
  const implementationId = createAlphaParityRuntimeComposition().reference
    .executedVerification.verifierImplementationId;
  observedExecutionAcceptances.set(runOutput, Object.freeze({
    runId: runOutput.id,
    traceId: runOutput.traceId,
    runStartedAtMs: 10,
    acceptedAtMs: 40,
    runCompletedAtMs: 50,
    requirementEvidence: emptyRequirementEvidence
      ? Object.freeze([])
      : Object.freeze([Object.freeze({
          requirement: "Reference behavior is available only to the independent official grader.",
          status: "unverified",
        })]),
    attempt: Object.freeze({
      startedAtMs: 20,
      operations: Object.freeze({ count: 1, commandCount: 1, failedCount: 0 }),
      docker: Object.freeze({
        implementationId,
        attemptNonce: "issued-attestation-attempt",
        completedAtMs: 30,
        containers: Object.freeze([Object.freeze({
          containerId: RELEASE_CONTAINER_ID,
          imageId: RELEASE_IMAGE_ID,
          attemptNonce: "issued-attestation-attempt",
          containerNonce: "issued-attestation-container",
          labels: Object.freeze({
            "com.futureagi.omega.executed-verifier": "true",
            "com.futureagi.omega.executed-verifier-attempt": "issued-attestation-attempt",
            "com.futureagi.omega.executed-verifier-container": "issued-attestation-container",
          }),
          workspaceBindHash: "f".repeat(64),
          cleanupIdentity: RELEASE_CONTAINER_ID,
          cleanupCompletedAtMs: 30,
        })]),
      }),
    }),
  }));
  const completion = recorder.recordCompletedRunCompletion(runOutput as never);
  if (completion.kind !== "executed-unverified") throw new Error("expected issued execution attestation");
  ledger.bindCompletedExecutionAttestation(completion.attestation);
  return {
    result: { status: "completed", alphaParityExecutionAttestation: completion.attestation },
    observation: ledger.snapshot(),
    privateDir,
  };
}

function route(overrides: Partial<TuiConfiguredProviderRoute> = {}): TuiConfiguredProviderRoute {
  return {
    backend: "openai",
    provider: "openai",
    providerId: "gpt-5.6-terra",
    model: "gpt-5.6-terra",
    authMode: "oauth",
    oauthAccountBinding: `sha256:${"a".repeat(64)}`,
    reasoningEffort: "xhigh",
    ...overrides,
  };
}

function runtime(overrides: Partial<TuiAgentParityRuntimeIdentity> = {}): TuiAgentParityRuntimeIdentity {
  return {
    hardIsolationProven: true,
    providerOperationDeadline: "none",
    terminalToolTimeoutMs: 0,
    runtimeTurnMode: "explicit-unbounded",
    ...overrides,
  };
}

function request(agentId = "test"): ModelRequest {
  return {
    agent: { id: agentId, name: agentId, instructions: "test", model: "gpt-5.6-terra" },
    messages: [{ role: "user", content: "test" }],
    tools: [],
    modalities: ["text"],
    reasoningEffort: "xhigh",
  };
}

async function observedProviderRun(testOnly = false): Promise<TuiReleaseRuntimeObservation> {
  let now = 10;
  const configured = route();
  const ledger = new TuiReleaseRuntimeObservationLedger({
    route: () => configured,
    mainAgentId: "test",
    testOnly,
    monotonicNowMs: () => now,
  });
  ledger.beginBenchmarkTrial();
  const runtimeRun = ledger.beginRuntimeRun();
  const provider: ModelProvider = {
    id: configured.providerId,
    supports: ["text"],
    async generate() {
      now = 34;
      return { content: "paid output" };
    },
  };
  await instrumentTuiReleaseProviderOperations(provider, ledger).generate(request());
  ledger.recordCompletedModelTurn(runtimeRun, 0);
  return ledger.snapshot();
}

function nonIssuedResult(value: unknown): Pick<AgentTaskResult, "status" | "alphaParityReceipt"> {
  return {
    status: "completed",
    alphaParityReceipt: value as NonNullable<AgentTaskResult["alphaParityReceipt"]>,
  };
}

function nonIssuedExecutionAttestationResult(
  value: unknown,
): Pick<AgentTaskResult, "status" | "alphaParityReceipt" | "alphaParityExecutionAttestation"> {
  return {
    status: "completed",
    alphaParityExecutionAttestation:
      value as NonNullable<AgentTaskResult["alphaParityExecutionAttestation"]>,
  };
}

describe("writeTuiAgentParityEvidence", () => {
  it("writes a runtime-issued execution attestation through the canonical v4 artifact", async () => {
    const issued = await issuedExecutionAttestationEvidence();
    const out = path.join(issued.privateDir, "runtime-active-route-witness.json");

    expect(writeTuiAgentParityEvidenceResult({
      taskResult: issued.result,
      runtime: runtime(),
      observation: issued.observation,
      env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
    })).toEqual({ written: true });
    const originalBytes = readFileSync(out, "utf8");
    const archive = JSON.parse(originalBytes) as Record<string, unknown>;
    expect(archive).toMatchObject({
      protocol: "omega-tui-release-runtime-evidence/v4",
      origin: "live-runtime-produced",
      agentExecutionAttestation: {
        protocol: "omega-alpha-parity-execution-attestation/v2",
      },
    });
    expect(archive).not.toHaveProperty("agentParity");
    expect(lstatSync(out).mode & 0o777).toBe(0o600);
    expect(writeTuiAgentParityEvidenceResult({
      taskResult: issued.result,
      runtime: runtime(),
      observation: issued.observation,
      env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
    })).toEqual({ written: false, failureCode: "runtime_evidence_write_failed" });
    expect(readFileSync(out, "utf8")).toBe(originalBytes);
  });

  it("returns bounded diagnostic codes without exposing evidence data", async () => {
    const issued = await issuedExecutionAttestationEvidence(true);
    const out = path.join(issued.privateDir, "runtime-diagnostic-route-witness.json");

    expect(writeTuiAgentParityEvidenceResult({
      taskResult: issued.result,
      runtime: runtime(),
      observation: issued.observation,
      env: {},
    })).toEqual({ written: false, failureCode: "output_path_missing" });

    expect(writeTuiAgentParityEvidenceResult({
      taskResult: issued.result,
      runtime: runtime(),
      observation: JSON.parse(JSON.stringify(issued.observation)) as TuiReleaseRuntimeObservation,
      env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
    })).toEqual({ written: false, failureCode: "runtime_observation_untrusted" });

    expect(writeTuiAgentParityEvidenceResult({
      taskResult: issued.result,
      runtime: runtime({ terminalToolTimeoutMs: 60_000 }),
      observation: issued.observation,
      env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
    })).toEqual({ written: false, failureCode: "runtime_identity_invalid" });

    expect(writeTuiAgentParityEvidenceResult({
      taskResult: {
        status: "completed",
        alphaParityReceipt: createAlphaParityRuntimeComposition().reference as never,
        alphaParityExecutionAttestation: issued.result.alphaParityExecutionAttestation!,
      },
      runtime: runtime(),
      observation: issued.observation,
      env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
    })).toEqual({ written: false, failureCode: "completion_evidence_invalid" });
  });

  it("writes an explicitly empty runtime-issued execution attestation without a quality claim", async () => {
    const issued = await issuedExecutionAttestationEvidence(true);
    const out = path.join(issued.privateDir, "runtime-empty-route-witness.json");

    expect(writeTuiAgentParityEvidence({
      taskResult: issued.result,
      runtime: runtime(),
      observation: issued.observation,
      env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
    })).toBe(true);
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
      protocol: "omega-tui-release-runtime-evidence/v4",
      agentExecutionAttestation: {
        protocol: "omega-alpha-parity-execution-attestation/v2",
        verifier: {
          result: {
            status: "unverified",
            withheldReason: "no_public_requirement_evidence",
            requirementEvidence: [],
          },
        },
      },
    });
  });

  it("writes canonical evidence when a completed main turn is followed by a metacognition call", async () => {
    const issued = await issuedExecutionAttestationEvidence(true, { includeOrganOperation: true });
    const out = path.join(issued.privateDir, "runtime-main-plus-organ-route-witness.json");

    expect(writeTuiAgentParityEvidenceResult({
      taskResult: issued.result,
      runtime: runtime(),
      observation: issued.observation,
      env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
    })).toEqual({ written: true });
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
      protocol: "omega-tui-release-runtime-evidence/v4",
      runtime: {
        providerOperations: {
          operationCount: 2,
          attempts: [
            { role: "main-turn", modelTurnIndex: 1 },
            { role: "organ" },
          ],
        },
        observations: { completedModelTurns: 1, maxCompletedModelTurnIndex: 1 },
      },
    });
  });

  it("returns a bounded code for an unbound main turn without leaking diagnostic inputs", async () => {
    const issued = await issuedExecutionAttestationEvidence(true, { bindMainTurn: false });
    const canary = "SECRET-CANARY-PATH-TOKEN";
    const result = writeTuiAgentParityEvidenceResult({
      taskResult: issued.result,
      runtime: runtime(),
      observation: issued.observation,
      env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: path.join(issued.privateDir, canary) },
    });

    expect(result).toEqual({ written: false, failureCode: "model_turn_binding_missing" });
    expect(JSON.stringify(result)).not.toContain(canary);
  });

  it("rejects static composition, copied JSON, and caller-declared success before writing", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-tui-parity-unissued-"));
    const observation = await observedProviderRun();
    const candidates = [
      createAlphaParityRuntimeComposition().reference,
      { protocol: "omega-alpha-parity-receipt/v4", completed: true, verified: true },
      JSON.parse(JSON.stringify({ protocol: "omega-alpha-parity-receipt/v4" })),
    ];
    for (const [index, candidate] of candidates.entries()) {
      const out = path.join(root, `${index}.json`);
      expect(writeTuiAgentParityEvidence({
        taskResult: nonIssuedResult(candidate),
        runtime: runtime(),
        observation,
        env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
      })).toBe(false);
      expect(existsSync(out)).toBe(false);
    }
  });

  it("rejects cloned observations and test-only provider paths even before a live receipt is available", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-tui-parity-observation-"));
    const original = await observedProviderRun();
    const candidates = [
      JSON.parse(JSON.stringify(original)) as TuiReleaseRuntimeObservation,
      await observedProviderRun(true),
    ];
    for (const [index, observation] of candidates.entries()) {
      const out = path.join(root, `${index}.json`);
      expect(writeTuiAgentParityEvidence({
        taskResult: nonIssuedResult(createAlphaParityRuntimeComposition().reference),
        runtime: runtime(),
        observation,
        env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
      })).toBe(false);
      expect(existsSync(out)).toBe(false);
    }
  });

  it("rejects forged, deserialized, and copied execution attestations before writing", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-tui-execution-attestation-unissued-"));
    const observation = await observedProviderRun();
    const forged = {
      protocol: "omega-alpha-parity-execution-attestation/v2",
      executionFingerprint: "a".repeat(64),
      completed: true,
      unverified: true,
    };
    const candidates = [
      forged,
      JSON.parse(JSON.stringify(forged)),
      { ...forged },
    ];
    for (const [index, candidate] of candidates.entries()) {
      const out = path.join(root, `${index}.json`);
      expect(writeTuiAgentParityEvidence({
        taskResult: nonIssuedExecutionAttestationResult(candidate),
        runtime: runtime(),
        observation,
        env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
      })).toBe(false);
      expect(existsSync(out)).toBe(false);
    }
  });

  it("requires exactly one runtime-issued completion evidence capability", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-tui-completion-evidence-xor-"));
    const out = path.join(root, "evidence.json");
    const observation = await observedProviderRun();
    expect(writeTuiAgentParityEvidence({
      taskResult: {
        status: "completed",
        alphaParityReceipt: createAlphaParityRuntimeComposition().reference as never,
        alphaParityExecutionAttestation: {
          protocol: "omega-alpha-parity-execution-attestation/v2",
        } as never,
      },
      runtime: runtime(),
      observation,
      env: { OMEGA_TUI_AGENT_PARITY_EVIDENCE_OUT: out },
    })).toBe(false);
    expect(existsSync(out)).toBe(false);
  });
});
