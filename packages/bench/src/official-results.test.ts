import { createHash } from "node:crypto";
import { chmod, link, mkdir as createDirectory, mkdtemp, open, readFile, rename, symlink, writeFile as writeNewFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createTerminalBenchOfficialRunManifest,
  createTerminalBenchOmegaOfficialRunManifest
} from "./official-adapter.js";
import {
  importTerminalBenchOfficialRunEvidence,
  parseTerminalBenchOfficialEvidenceArtifact,
  parseTerminalBenchOfficialRunManifestArtifact,
  terminalBenchOfficialCodeWorkerSessionId,
  validateTerminalBenchOfficialHarborJob
} from "./official-results.js";
import { terminalBenchBridgeVerificationCommandSha256 } from "./bridge-verification.js";
import { resolveTerminalBenchHtmlSanitizerVerificationProfile } from "./html-sanitizer-verification.js";

// The importer refuses run evidence anyone but its owner can write, so fixtures are created owner-only
// instead of with the umask's default modes (umask 002 would leave them group-writable).
function writeFile(file: string, data: string | Uint8Array, options?: BufferEncoding | { encoding?: BufferEncoding }): Promise<void> {
  return writeNewFile(file, data, { ...(typeof options === "string" ? { encoding: options } : options), mode: 0o600 });
}

function mkdir(dir: string, options: { recursive?: boolean } = {}): Promise<string | undefined> {
  return createDirectory(dir, { ...options, mode: 0o700 });
}

// Critical-path coverage for the official Terminal-Bench results/import path
// (`official-results.ts`, the file that produces leaderboard-facing evidence).
// All tests drive the real public entry point `importTerminalBenchOfficialRunEvidence`
// against deterministic on-disk fixtures written into an OS temp dir; they exercise
// the internal result parsing, normalization, and aggregation (resolved/total/mean
// accuracy, pass counts, reward-based resolution, pass@k, redaction, determinism).
// No model spend, no docker, no .omega/ or jobs/ writes.

// Mirrors the file-under-test `hashStrings` helper so we can assert the exact
// instruction hash that redaction must produce.
function hashStrings(values: readonly string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}

async function makeRunDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(tmpdir(), prefix));
}

async function writeRun(
  runDir: string,
  metadata: Record<string, unknown>,
  results: unknown
): Promise<void> {
  await writeFile(path.join(runDir, "run_metadata.json"), JSON.stringify(metadata), "utf8");
  await writeFile(path.join(runDir, "results.json"), JSON.stringify(results), "utf8");
}

async function writeHarborRun(
  runDir: string,
  trials: readonly Record<string, unknown>[],
  jobResult: Record<string, unknown> = {}
): Promise<void> {
  await writeFile(path.join(runDir, "config.json"), JSON.stringify({
    job_name: path.basename(runDir),
    jobs_dir: path.dirname(runDir),
    n_attempts: 1,
    n_concurrent_trials: 1,
    agents: [{ name: "oracle" }],
    datasets: [{ name: "terminal-bench", version: "2.0", n_tasks: trials.length }]
  }), "utf8");
  await writeFile(path.join(runDir, "result.json"), JSON.stringify({
    id: "canonical-harbor-job",
    n_total_trials: trials.length,
    ...jobResult
  }), "utf8");
  for (const [index, trial] of trials.entries()) {
    const trialDir = path.join(runDir, `canonical-trial-${index + 1}`);
    await mkdir(trialDir, { recursive: true });
    await writeFile(path.join(trialDir, "result.json"), JSON.stringify(trial), "utf8");
  }
}

function harborManifestForRun(runDir: string) {
  return createTerminalBenchOfficialRunManifest({
    runner: "harbor",
    harborExecutable: "harbor",
    agent: "oracle",
    dataset: "terminal-bench@2.0",
    outputPath: path.dirname(runDir),
    jobName: path.basename(runDir)
  });
}

async function writeBridgeMetadata(
  runDir: string,
  trialName: string,
  metadata: Record<string, unknown>
): Promise<void> {
  const agentDir = path.join(runDir, trialName, "agent");
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(agentDir, "omega-bridge.meta.json"), JSON.stringify(metadata), "utf8");
}

const parityFingerprint = "a".repeat(64);
const sanitizerInstruction = "Implement a command-line HTML sanitizer script that accepts an HTML file, removes browser-executable JavaScript, and preserves safe markup.";
const sanitizerProfile = resolveTerminalBenchHtmlSanitizerVerificationProfile(sanitizerInstruction);
if (sanitizerProfile === undefined) {
  throw new Error("expected HTML sanitizer verification profile");
}

function passingSanitizerHostVerification(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    profile_id: sanitizerProfile.id,
    command_sha256: terminalBenchBridgeVerificationCommandSha256(sanitizerProfile.command),
    executed: true,
    passed: true,
    exit_code: 0,
    timed_out: false,
    output_preview: "OMEGA_HOST_HTML_SANITIZER_PROFILE: PASS clean=3 xss=7 filter=/app/filter.py",
    ...overrides
  };
}

function bridgeVerificationTrial(
  instruction: string,
  hostVerification?: Record<string, unknown>
): Record<string, unknown> {
  const verificationCommand = "python3 verify.py";
  const observedOutput = "independent verification passed";
  const capturedCommand = {
    name: "terminal.exec",
    ok: true,
    contentPreview: JSON.stringify({
      exitCode: 0,
      timedOut: false,
      stdout: observedOutput,
      stderr: ""
    }),
    terminalExec: {
      commandSha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
      commandPreview: verificationCommand,
      exitCode: 0,
      timedOut: false
    }
  };
  return {
    task_id: "bridge-verification-task",
    trial_name: "bridge-verification-trial",
    instruction,
    is_resolved: true,
    agent_result: {
      tool_results: [capturedCommand]
    },
    bridge_verification: {
      protocol: "omega-terminal-bench-bridge-verification/v0",
      status: "passed",
      passed: true,
      verification_command: verificationCommand,
      observed_output: observedOutput,
      asset_grounding: "verified /app/filter.py",
      not_stub_reason: "the filter removes executable input",
      executed_command: {
        command_sha256: terminalBenchBridgeVerificationCommandSha256(verificationCommand),
        command_preview: verificationCommand,
        output_preview: observedOutput,
        exit_code: 0,
        timed_out: false
      },
      ...(hostVerification !== undefined ? { host_verification: hostVerification } : {})
    }
  };
}

type CodeWorkerIdentityField = "runId" | "traceId" | "sessionId" | "agentId" | "providerId";

interface ProductionHarborProofFixtureOptions {
  readonly trialName?: string;
  readonly command?: string;
  readonly commandPreview?: string;
  readonly observedOutput?: string;
  readonly claimedOutput?: string;
  readonly proofCommandSha256?: string;
  readonly proofExitCode?: number;
  readonly proofTimedOut?: boolean;
  readonly sidecarReference?: string;
  readonly sidecarFilePath?: string;
  readonly writeSidecar?: boolean;
  readonly referenceIdentity?: Partial<Record<CodeWorkerIdentityField, string | undefined>>;
  readonly sidecarIdentity?: Partial<Record<CodeWorkerIdentityField, string | undefined>>;
  readonly bridgeVerificationOverride?: Record<string, unknown>;
  readonly bridgeContent?: string;
}

function productionTerminalExecToolResult(input: {
  readonly command: string;
  readonly commandPreview?: string;
  readonly observedOutput: string;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
}): {
  readonly name: "terminal.exec";
  readonly ok: boolean;
  readonly contentPreview: string;
  readonly terminalExec: {
    readonly commandSha256: string;
    readonly commandPreview: string;
    readonly cwd: "/app";
    readonly exitCode: number;
    readonly timedOut: boolean;
  };
} {
  const commandSha256 = terminalBenchBridgeVerificationCommandSha256(input.command);
  const commandPreview = input.commandPreview ?? input.command;
  const exitCode = input.exitCode ?? 0;
  const timedOut = input.timedOut ?? false;
  return {
    name: "terminal.exec",
    ok: exitCode === 0 && !timedOut,
    contentPreview: JSON.stringify({
      commandSha256,
      commandPreview,
      cwd: "/app",
      exitCode,
      timedOut,
      stdout: `${input.observedOutput}\n`,
      stderr: ""
    }),
    terminalExec: {
      commandSha256,
      commandPreview,
      cwd: "/app",
      exitCode,
      timedOut
    }
  };
}

async function writeProductionHarborProofFixture(
  runDir: string,
  options: ProductionHarborProofFixtureOptions = {}
): Promise<{ readonly agentDir: string; readonly sidecarPath: string }> {
  const trialName = options.trialName ?? "production-proof__abc123";
  const trialDir = path.join(runDir, trialName);
  const agentDir = path.join(trialDir, "agent");
  const sidecarPath = options.sidecarFilePath ?? path.join(agentDir, "omega-tb-result.json.code-worker.json");
  const sidecarReference = options.sidecarReference ?? sidecarPath;
  const command = options.command ?? "python3 /tmp/omega_probe_production.py";
  const commandPreview = options.commandPreview ?? command;
  const observedOutput = options.observedOutput ?? "production contract probe: PASS cases=7";
  const claimedOutput = options.claimedOutput ?? observedOutput;
  const commandSha256 = terminalBenchBridgeVerificationCommandSha256(command);
  const capturedToolResult = productionTerminalExecToolResult({ command, commandPreview, observedOutput });
  const capturedContentPreview = capturedToolResult.contentPreview;
  const codeWorker = {
    protocol: "omega-code-worker-chat-run/v0",
    runId: "run_production_sidecar",
    traceId: "trace_production_sidecar",
    sessionId: terminalBenchOfficialCodeWorkerSessionId(trialName),
    agentId: "omega-tb",
    providerId: "omega-terminal-bench-code-worker",
    ...options.referenceIdentity,
    out: sidecarReference
  };
  const sidecarIdentity = {
    runId: "run_production_sidecar",
    traceId: "trace_production_sidecar",
    sessionId: terminalBenchOfficialCodeWorkerSessionId(trialName),
    agentId: "omega-tb",
    providerId: "omega-terminal-bench-code-worker",
    ...options.sidecarIdentity
  };
  const bridgeVerification = options.bridgeVerificationOverride ?? {
    protocol: "omega-terminal-bench-bridge-verification/v0",
    status: "passed",
    passed: true,
    missingFields: [],
    verificationCommand: command,
    observedOutput: claimedOutput,
    assetGrounding: "inspected the provided task contract and /app implementation",
    notStubReason: "the implemented behavior uses actual inputs and verifies seven concrete contract cases",
    executedCommand: {
      commandSha256: options.proofCommandSha256 ?? commandSha256,
      commandPreview,
      cwd: "/app",
      exitCode: options.proofExitCode ?? 0,
      timedOut: options.proofTimedOut ?? false,
      outputPreview: claimedOutput === observedOutput ? capturedContentPreview : claimedOutput
    }
  };

  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(runDir, "config.json"), JSON.stringify({
    job_name: path.basename(runDir),
    jobs_dir: path.dirname(runDir),
    n_attempts: 1,
    n_concurrent_trials: 1,
    agents: [{ import_path: "omega_tb_agent:OmegaTerminalBenchAgent", model_name: "test-model" }],
    datasets: [{ name: "terminal-bench", version: "2.0", n_tasks: 1 }]
  }), "utf8");
  await writeFile(path.join(runDir, "result.json"), JSON.stringify({
    id: "production-harbor-job",
    n_total_trials: 1
  }), "utf8");
  await writeFile(path.join(trialDir, "result.json"), JSON.stringify({
    id: "production-harbor-trial",
    task_name: "production-proof",
    trial_name: trialName,
    instruction: "Exercise the production proof contract.",
    agent_result: {
      n_input_tokens: 101,
      n_output_tokens: 23,
      metadata: {
        omega_bridge: {
          ok: true,
          bridge_verification: bridgeVerification,
          code_worker: codeWorker
        }
      }
    },
    verifier_result: { rewards: { reward: 1 } }
  }), "utf8");
  await writeFile(path.join(agentDir, "omega-bridge.meta.json"), JSON.stringify({
    runner: "harbor",
    ok: true,
    bridge_verification: bridgeVerification,
    code_worker: codeWorker
  }), "utf8");
  await writeFile(path.join(agentDir, "omega-tb-result.json"), JSON.stringify({
    ok: true,
    ...(options.bridgeContent !== undefined ? { content: options.bridgeContent } : {}),
    bridge_verification: bridgeVerification,
    code_worker: codeWorker
  }), "utf8");
  if (options.writeSidecar !== false) {
    await mkdir(path.dirname(sidecarPath), { recursive: true });
    await writeFile(sidecarPath, JSON.stringify({
      protocol: codeWorker.protocol,
      status: "succeeded",
      ...sidecarIdentity,
      toolResults: [capturedToolResult]
    }), "utf8");
  }
  return { agentDir, sidecarPath };
}

function strictParityManifest() {
  return createTerminalBenchOmegaOfficialRunManifest({
    harborExecutable: "harbor",
    model: "test-model",
    agentKwargs: ["omega_agent_parity=1"]
  });
}

function parityTrial(
  overrides: {
    readonly fingerprint?: string;
    readonly profileId?: string;
    readonly attemptCount?: number;
    readonly benchmarkSide?: Record<string, boolean>;
    readonly currentContract?: boolean;
    readonly releaseAttemptId?: string;
    readonly malformedReceipt?: boolean;
    readonly taskId?: string;
    readonly runTaskId?: string;
    readonly taskBindingSha256?: string;
  } = {}
): Record<string, unknown> {
  if (overrides.currentContract === true) {
    return currentParityTrial(overrides);
  }
  return {
    task_id: "parity-task",
    trial_name: "parity-trial",
    is_resolved: true,
    agent_parity: {
      protocol: "omega-agent-parity-receipt/v1",
      sharedFingerprint: overrides.fingerprint ?? parityFingerprint,
      sharedIdentity: {
        organProfile: { profileId: overrides.profileId ?? "alpha-parity-v1" },
        executionMode: { bridge: "standard", relay: "single", replay: "none" }
      },
      declaredSurface: {
        surfaceName: "terminal-bench-official",
        promptHash: "b".repeat(64),
        toolInventoryHash: "c".repeat(64),
        sandboxId: "terminal-bench-sandbox/v1",
        approvalMode: "operator-approval",
        durabilityBackend: "omega-run-memory/v1",
        rsiEnabled: false
      }
    },
    parity_mode: {
      enabled: true,
      profile_id: overrides.profileId ?? "alpha-parity-v1",
      attempt_count: overrides.attemptCount ?? 1,
      benchmark_side: {
        decomposition: false,
        adversarial_verification: false,
        proof_search: false,
        process_retry: false,
        replay: false,
        multi_model_relay: false,
        ...overrides.benchmarkSide
      }
    },
    alpha_launch_manifest: {
      protocol: "omega-terminal-bench-alpha-launch-manifest/v1",
      receipt_protocol: "omega-agent-parity-receipt/v1",
      shared_fingerprint: overrides.fingerprint ?? parityFingerprint,
      profile_id: overrides.profileId ?? "alpha-parity-v1",
      execution_mode: { bridge: "standard", relay: "single", replay: "none" },
      runtime: {
        bridge: "standard",
        official_run: true,
        alpha_parity: true,
        code_worker_alpha_parity: true
      },
      code_worker_attempts: 1,
      benchmark_side: {
        decomposition: false,
        adversarial_verification: false,
        proof_search: false,
        verification_retry: false,
        process_retry: false,
        replay: false,
        multi_model_relay: false
      }
    }
  };
}

function currentParityTrial(overrides: {
  readonly fingerprint?: string;
  readonly profileId?: string;
  readonly attemptCount?: number;
  readonly benchmarkSide?: Record<string, boolean>;
  readonly releaseAttemptId?: string;
  readonly malformedReceipt?: boolean;
  readonly taskId?: string;
  readonly runTaskId?: string;
  readonly taskBindingSha256?: string;
}): Record<string, unknown> {
  const releaseAttemptId = overrides.releaseAttemptId ?? "alpha-release-attempt:official-results";
  const taskId = overrides.taskId ?? "terminal-bench-task:official-results";
  const taskBindingSha256 = overrides.taskBindingSha256 ?? "f".repeat(64);
  const verifierAttemptId = "alpha-verifier-attempt:official-results";
  const containerNonce = "alpha-container-nonce:official-results";
  const requirementEvidence = [{ requirement: "grader-backed task contract", status: "verified" }];
  const composition = {
    protocol: "omega-alpha-runtime-composition-reference/v1",
    profileId: overrides.profileId ?? "alpha-parity-v1",
    compositionFingerprint: "b".repeat(64),
    executedVerification: {
      isolationUnavailable: "block",
      verifierImplementationId: "omega-core-docker-workspace-snapshot/v1"
    }
  };
  const receiptBody = {
    protocol: "omega-alpha-parity-receipt/v4",
    release: {
      protocol: "omega-alpha-parity-release-attempt/v1",
      target: "terminal-bench-v2",
      attemptId: releaseAttemptId,
      taskId,
      taskBindingSha256
    },
    composition,
    run: {
      runId: "official-results-run",
      taskId: overrides.runTaskId ?? taskId,
      taskAttemptId: "alpha-task-attempt:official-results",
      startedAtMs: 1_000,
      endedAtMs: 4_000,
      outcome: "completed"
    },
    verifier: {
      attemptId: verifierAttemptId,
      isolation: {
        implementationId: "omega-core-docker-workspace-snapshot/v1",
        imageId: `sha256:${"c".repeat(64)}`,
        containerId: "d".repeat(64),
        attemptNonce: verifierAttemptId,
        containerNonce,
        labels: {
          "com.futureagi.omega.executed-verifier": "true",
          "com.futureagi.omega.executed-verifier-attempt": verifierAttemptId,
          "com.futureagi.omega.executed-verifier-container": containerNonce
        },
        workspaceBindHash: "e".repeat(64)
      },
      startedAtMs: 1_500,
      endedAtMs: 3_500,
      outcome: "verified",
      result: {
        status: "verified",
        requirementEvidence,
        requirementEvidenceHash: canonicalHash(requirementEvidence)
      },
      operations: { count: 1, commandCount: 1, failedCount: 0 },
      cleanup: { identity: "d".repeat(64), completedAtMs: 3_400, outcome: "completed" }
    }
  };
  const receiptFingerprint = overrides.malformedReceipt === true
    ? "f".repeat(64)
    : canonicalHash(receiptBody);
  const receipt = { ...receiptBody, receiptFingerprint };
  return {
    task_id: "parity-task",
    trial_name: "parity-trial",
    is_resolved: true,
    agent_parity: receipt,
    parity_mode: {
      enabled: true,
      profile_id: overrides.profileId ?? "alpha-parity-v1",
      attempt_count: overrides.attemptCount ?? 1,
      benchmark_side: {
        decomposition: false,
        adversarial_verification: false,
        proof_search: false,
        process_retry: false,
        replay: false,
        multi_model_relay: false,
        ...overrides.benchmarkSide
      }
    },
    alpha_launch_manifest: {
      protocol: "omega-terminal-bench-alpha-launch-manifest/v2",
      receipt_archive_protocol: "omega-alpha-parity-receipt/v4",
      receipt_fingerprint: receiptFingerprint,
      receipt_archive_sha256: canonicalHash(receipt),
      release_target: "terminal-bench-v2",
      release_attempt_id: releaseAttemptId,
      code_worker_run_id: receipt.run.runId,
      task_attempt_id: receipt.run.taskAttemptId,
      composition_fingerprint: composition.compositionFingerprint,
      profile_id: composition.profileId,
      executed_verifier_implementation_id: composition.executedVerification.verifierImplementationId,
      execution_mode: { bridge: "standard", relay: "single", replay: "none" },
      runtime: {
        bridge: "standard",
        official_run: true,
        alpha_parity: true,
        code_worker_alpha_parity: true
      },
      code_worker_attempts: 1,
      benchmark_side: {
        decomposition: false,
        adversarial_verification: false,
        proof_search: false,
        verification_retry: false,
        process_retry: false,
        replay: false,
        multi_model_relay: false
      }
    }
  };
}

function officialGraderHandoffTrial(overrides: {
  readonly omitGraderResult?: boolean;
  readonly graderStatus?: "passed" | "failed";
  readonly reward?: number;
  readonly graderResultOverrides?: Record<string, unknown>;
  readonly handoffRuntimeBindingSha256?: string;
} = {}): Record<string, unknown> {
  const taskId = "parity-task";
  const trialName = "parity-trial";
  const taskBindingSha256 = "f".repeat(64);
  const compositionFingerprint =
    "690a375c7a40beec005697051001383f60e5cd8cbdea5ab9e91d93922011bcb4";
  const containerId = "d".repeat(64);
  const imageId = `sha256:${"c".repeat(64)}`;
  const handoffAuthority = "harbor_terminal_bench_official_grader";
  const coreRuntimeAuthority = "terminal_bench_official_grader_exact_task_runtime/v1";
  const runtimeProtocol = "omega-terminal-bench-official-harbor-runtime/v1";
  const containerName = "harbor-main-parity-trial";
  const composeProject = "harbor-parity-trial";
  const composeService = "main";
  const networkMode = "harbor-parity-trial-default";
  const dockerExecutableSha256 = "a".repeat(64);
  const release = {
    protocol: "omega-alpha-parity-release-attempt/v1",
    target: "terminal-bench-v2",
    attemptId: "alpha-release-attempt:official-grader-handoff",
    taskId,
    taskBindingSha256
  };
  const composition = {
    protocol: "omega-alpha-runtime-composition-reference/v1",
    profileId: "alpha-parity-v1",
    compositionFingerprint,
    executedVerification: {
      isolationUnavailable: "block",
      verifierImplementationId: "omega-core-docker-workspace-snapshot/v1"
    }
  };
  const run = {
    runId: "official-grader-handoff-run",
    taskId,
    taskAttemptId: "official-grader-handoff-task-attempt",
    startedAtMs: 1_000,
    endedAtMs: 4_000,
    outcome: "completed"
  };
  const runtimeWithoutBinding = {
    protocol: runtimeProtocol,
    trialName,
    taskId,
    taskBindingSha256,
    containerId,
    containerName,
    imageId,
    composeProject,
    composeService,
    networkMode,
    dockerExecutableSha256
  };
  const computedRuntimeBindingSha256 = createHash("sha256").update([
    runtimeProtocol,
    trialName,
    taskId,
    taskBindingSha256,
    containerId,
    containerName,
    imageId,
    composeProject,
    composeService,
    networkMode,
    dockerExecutableSha256
  ].join("\0"), "utf8").digest("hex");
  const runtimeBindingSha256 = overrides.handoffRuntimeBindingSha256 ??
    computedRuntimeBindingSha256;
  const runtime = { ...runtimeWithoutBinding, runtimeBindingSha256 };
  const deferral = {
    status: "deferred_to_official_grader",
    authority: coreRuntimeAuthority,
    executedVerificationStatus: "not-run",
    capability: "isolated_source_dependencies"
  };
  const officialGrader = {
    authority: handoffAuthority,
    status: "pending",
    runtime
  };
  const handoffBody = {
    protocol: "omega-alpha-parity-official-grader-handoff/v1",
    release,
    composition,
    run,
    deferral,
    officialGrader
  };
  const handoffFingerprint = canonicalHash(handoffBody);
  const handoff = { ...handoffBody, handoffFingerprint };
  const graderStatus = overrides.graderStatus ?? "passed";
  const reward = overrides.reward ?? (graderStatus === "passed" ? 1 : 0);
  const graderResult = {
    protocol: "omega-alpha-parity-official-grader-result/v1",
    authority: coreRuntimeAuthority,
    status: graderStatus,
    handoffFingerprint,
    taskId,
    taskBindingSha256,
    trialName,
    containerId,
    imageId,
    runtimeBindingSha256,
    ...overrides.graderResultOverrides
  };
  return {
    task_id: taskId,
    trial_name: trialName,
    is_resolved: reward > 0,
    agent_official_grader_handoff: handoff,
    parity_mode: {
      enabled: true,
      profile_id: "alpha-parity-v1",
      attempt_count: 1,
      benchmark_side: {
        decomposition: false,
        adversarial_verification: false,
        proof_search: false,
        process_retry: false,
        replay: false,
        multi_model_relay: false
      }
    },
    verifier_result: {
      rewards: { reward },
      ...(!overrides.omitGraderResult
        ? {
            metadata: {
              omega_alpha_parity_official_grader: graderResult
            }
          }
        : {})
    }
  };
}

function canonicalHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  throw new TypeError("fixtures must be JSON");
}

describe("official results: resolved/total/mean aggregation", () => {
  it("parses a known payload to the right resolved/total counts, mean accuracy, and failure-mode breakdown", async () => {
    const runDir = await makeRunDir("omega-official-results-known-");
    await writeRun(
      runDir,
      { run_id: "known-run", dataset_name: "terminal-bench", dataset_version: "2.0" },
      {
        results: [
          { task_id: "task-a", trial_name: "trial-1", is_resolved: true },
          { task_id: "task-b", trial_name: "trial-1", is_resolved: false, failure_mode: "test_failed" },
          { task_id: "task-c", trial_name: "trial-1", is_resolved: true },
          { task_id: "task-d", trial_name: "trial-1", is_resolved: false, failure_mode: "test_failed" }
        ]
      }
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary.totalTrials).toBe(4);
    expect(evidence.summary.resolvedTrials).toBe(2);
    expect(evidence.summary.unresolvedTrials).toBe(2);
    // mean accuracy = resolvedTrials / totalTrials
    expect(evidence.summary.accuracy).toBeCloseTo(0.5, 12);
    expect(evidence.summary.resolvedTaskIds).toEqual(["task-a", "task-c"]);
    expect(evidence.summary.unresolvedTaskIds).toEqual(["task-b", "task-d"]);
    // failure modes counted only over unresolved trials
    expect(evidence.summary.failureModeCounts).toEqual({ test_failed: 2 });
    expect(evidence.metadata.runId).toBe("known-run");
  });

  it("derives resolution and failure mode from verifier reward when no explicit is_resolved is present (positive + negative)", async () => {
    const runDir = await makeRunDir("omega-official-results-reward-");
    await writeRun(
      runDir,
      { run_id: "reward-run" },
      {
        results: [
          // reward > 0 -> resolved, no explicit boolean
          { task_id: "win", trial_name: "t1", verifier_result: { rewards: { reward: 1 } } },
          // reward == 0 -> unresolved, failureMode reward_0
          { task_id: "zero", trial_name: "t1", verifier_result: { rewards: { reward: 0 } } },
          // negative reward -> unresolved (must not crash, must not count as a win), failureMode reward_-1
          { task_id: "neg", trial_name: "t1", verifier_result: { rewards: { reward: -1 } } }
        ]
      }
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary.totalTrials).toBe(3);
    expect(evidence.summary.resolvedTrials).toBe(1);
    expect(evidence.summary.resolvedTaskIds).toEqual(["win"]);
    expect(evidence.trials.find((t) => t.taskId === "win")?.isResolved).toBe(true);
    expect(evidence.trials.find((t) => t.taskId === "zero")?.isResolved).toBe(false);
    expect(evidence.trials.find((t) => t.taskId === "neg")?.isResolved).toBe(false);
    // negative reward is reflected verbatim in the synthesized failure mode
    expect(evidence.summary.failureModeCounts).toEqual({ "reward_0": 1, "reward_-1": 1 });
  });

  it("does not accept a self-reported agent success as an official grader pass", async () => {
    const runDir = await makeRunDir("omega-official-results-ungraded-agent-success-");
    await writeRun(
      runDir,
      { run_id: "ungraded-agent-success" },
      {
        results: [{
          task_id: "ungraded",
          trial_name: "t1",
          passed: true,
          success: true
        }]
      }
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]).toMatchObject({ isResolved: null, failureMode: "unknown" });
    expect(evidence.summary.resolvedTrials).toBe(0);
    expect(evidence.summary.unresolvedTrials).toBe(1);
  });

  it("derives a retryable provider transport signal from an ungraded worker failure", async () => {
    const runDir = await makeRunDir("omega-official-results-provider-transport-");
    await writeRun(runDir, { run_id: "provider-transport" }, {
      results: [{
        task_id: "transport-task",
        trial_name: "transport-trial",
        exception_info: {
          exception_type: "RuntimeError",
          exception_message: "native code-worker process failed: fetch failed"
        },
        agent_result: {
          metadata: {
            omega_bridge: {
              code_worker: {
                attempts: [{
                  error: "fetch failed",
                  failure: { causeCode: "ERR_HTTP2_INVALID_SESSION" }
                }]
              },
              bridge_progress: {
                stage: "bridge_failed",
                events: [
                  { stage: "code_worker_process_transient_failure_exhausted", maxProcessRetries: 0 },
                  { stage: "bridge_failed" }
                ]
              }
            }
          }
        }
      }]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]).toMatchObject({
      isResolved: null,
      failureMode: "RuntimeError",
      bridgeTransportFailure: {
        protocol: "omega-terminal-bench-provider-transport-failure/v0",
        category: "provider_transport",
        retryable: true,
        causeCodes: ["ERR_HTTP2_INVALID_SESSION"]
      },
      bridgeProgress: {
        bridgeFailed: true,
        attemptTimeouts: 0,
        processRetries: 0,
        stageCounts: { code_worker_process_transient_failure_exhausted: 1 }
      }
    });
    expect(JSON.stringify(evidence)).not.toContain("native code-worker process failed");
  });

  it("normalizes the real failed Codex request transport envelope from bridge metadata", async () => {
    const runDir = await makeRunDir("omega-official-results-codex-transport-");
    const trialName = "codex-transport-trial";
    await writeBridgeMetadata(runDir, trialName, {
      ok: false,
      timed_out: false,
      return_code: 1,
      code_worker: {
        salvaged: true,
        attempts: [{
          protocol: "omega-code-worker-chat-run/v0",
          status: "failed",
          error: "Codex request transport failed before response headers: TLS record integrity failure",
          failure: {
            protocol: "omega-code-worker-failure/v0",
            aborted: false,
            errorName: "CodexTransportError",
            errorCode: "CODEX_TRANSPORT_REQUEST_FAILED",
            causeName: "TypeError",
            modelRetryCount: 0
          }
        }]
      },
      progress: {
        protocol: "omega-terminal-bench-bridge-progress/v0",
        stage: "bridge_failed",
        events: [{ stage: "bridge_failed", message: "TLS record integrity failure" }]
      }
    });
    await writeFile(
      path.join(runDir, trialName, "agent", "omega-tb-result.json.progress.json"),
      JSON.stringify({
        protocol: "omega-terminal-bench-bridge-progress/v0",
        stage: "bridge_failed",
        events: [{ stage: "bridge_failed", message: "TLS record integrity failure" }]
      }),
      "utf8"
    );
    await writeRun(runDir, { run_id: "codex-transport" }, {
      results: [{
        task_id: "transport-task",
        trial_name: trialName,
        exception_info: {
          exception_type: "RuntimeError",
          exception_message: "Code worker failed"
        }
      }]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]).toMatchObject({
      isResolved: null,
      failureMode: "RuntimeError",
      bridgeTransportFailure: {
        protocol: "omega-terminal-bench-provider-transport-failure/v0",
        category: "provider_transport",
        retryable: true,
        causeCodes: ["CODEX_TRANSPORT_REQUEST_FAILED"]
      },
      bridgeProgress: {
        bridgeFailed: true,
        attemptTimeouts: 0,
        stageCounts: { bridge_failed: 1 }
      }
    });
    expect(evidence.trials[0]?.bridgeProgress?.stageCounts["code_worker_process_transient_failure_exhausted"]).toBeUndefined();
  });

  it("derives a retryable provider overload from the v4 Harbor metadata shape when transport_failure is null", async () => {
    const runDir = await makeRunDir("omega-official-results-provider-overload-");
    await writeRun(runDir, { run_id: "provider-overload" }, {
      results: [{
        task_id: "overloaded-task",
        trial_name: "overloaded-trial",
        agent_result: {
          metadata: {
            omega_bridge: {
              transport_failure: null,
              code_worker: {
                salvaged: true,
                attempts: [{
                  processAttempt: 0,
                  protocol: "omega-code-worker-chat-run/v0",
                  status: "failed",
                  error: "Our servers are currently overloaded. Please try again later.",
                  failure: {
                    protocol: "omega-code-worker-failure/v0",
                    aborted: false,
                    errorName: "Error",
                    errorCode: "OMEGA_PROVIDER_OVERLOADED",
                    modelRetryCount: 3,
                    modelRetries: [{ attempt: 1 }, { attempt: 2 }, { attempt: 3 }]
                  }
                }]
              }
            }
          }
        }
      }]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]).toMatchObject({
      isResolved: null,
      bridgeTransportFailure: {
        protocol: "omega-terminal-bench-provider-transport-failure/v0",
        category: "provider_transport",
        retryable: true,
        causeCodes: ["OMEGA_PROVIDER_OVERLOADED"]
      }
    });
  });

  it("does not infer provider transport evidence from TLS or fetch-failure text alone", async () => {
    const runDir = await makeRunDir("omega-official-results-transport-text-only-");
    const cases = [
      {
        trialName: "tls-text-only",
        status: "failed",
        error: "CodexTransportError CODEX_TRANSPORT_REQUEST_FAILED: TLS record integrity failure",
        failure: { protocol: "omega-code-worker-failure/v0" }
      },
      {
        trialName: "fetch-text-only",
        status: "failed",
        error: "fetch failed: TLS record integrity failure",
        failure: { protocol: "omega-code-worker-failure/v0", errorName: "TypeError" }
      },
      {
        trialName: "codex-envelope-not-failed",
        status: "completed",
        error: "TLS record integrity failure",
        failure: {
          protocol: "omega-code-worker-failure/v0",
          aborted: false,
          errorName: "CodexTransportError",
          errorCode: "CODEX_TRANSPORT_REQUEST_FAILED"
        }
      },
      {
        trialName: "codex-envelope-aborted",
        status: "failed",
        error: "TLS record integrity failure",
        failure: {
          protocol: "omega-code-worker-failure/v0",
          aborted: true,
          errorName: "CodexTransportError",
          errorCode: "CODEX_TRANSPORT_REQUEST_FAILED"
        }
      },
      {
        trialName: "codex-envelope-wrong-protocol",
        status: "failed",
        error: "TLS record integrity failure",
        failure: {
          protocol: "model-authored-failure/v0",
          aborted: false,
          errorName: "CodexTransportError",
          errorCode: "CODEX_TRANSPORT_REQUEST_FAILED"
        }
      }
    ];
    for (const fixture of cases) {
      await writeBridgeMetadata(runDir, fixture.trialName, {
        ok: false,
        code_worker: {
          salvaged: true,
          attempts: [{
            status: fixture.status,
            error: fixture.error,
            failure: fixture.failure
          }]
        }
      });
    }
    await writeRun(runDir, { run_id: "transport-text-only" }, {
      results: cases.map((fixture) => ({
        task_id: fixture.trialName,
        trial_name: fixture.trialName,
        exception_info: { exception_type: "RuntimeError", exception_message: fixture.error }
      }))
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials).toHaveLength(cases.length);
    expect(evidence.trials.every((trial) => trial.bridgeTransportFailure === undefined)).toBe(true);
  });
});

describe("official results: strict agent-parity evidence", () => {
  it("uses the composition fingerprint as the shared identity while validating the distinct v4 receipt fingerprint", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-v4-valid-");
    const trial = parityTrial({ currentContract: true });
    const receipt = trial.agent_parity as {
      readonly receiptFingerprint: string;
      readonly composition: { readonly compositionFingerprint: string };
    };
    expect(receipt.receiptFingerprint).not.toBe(receipt.composition.compositionFingerprint);
    await writeRun(runDir, { run_id: "strict-parity-v4-valid" }, {
      results: [trial]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "passed",
      agentParityDistinctFingerprints: [receipt.composition.compositionFingerprint],
      agentParityExpectedAlphaFingerprint: receipt.composition.compositionFingerprint,
      agentParityLaunchMissingCount: 0,
      agentParityLaunchInvalidCount: 0,
      agentParityLaunchMismatchCount: 0
    });
    expect(evidence.trials[0]?.agentParity?.protocol).toBe("omega-alpha-parity-receipt/v4");
    expect(evidence.trials[0]?.agentParity?.sharedFingerprint).toBe(
      receipt.composition.compositionFingerprint
    );
    expect(evidence.trials[0]?.alphaParityLaunch?.protocol).toBe(
      "omega-terminal-bench-alpha-launch-manifest/v2"
    );
    expect(evidence.trials[0]?.alphaParityLaunch?.sharedFingerprint).toBe(
      receipt.composition.compositionFingerprint
    );
  });

  it("finalizes an official-grader handoff only after a fully bound Harbor grader pass", async () => {
    const runDir = await makeRunDir("omega-official-results-handoff-valid-");
    const trial = officialGraderHandoffTrial();
    const handoff = trial.agent_official_grader_handoff as {
      readonly protocol: string;
      readonly handoffFingerprint: string;
      readonly composition: { readonly compositionFingerprint: string };
      readonly release: { readonly taskBindingSha256: string };
      readonly deferral: {
        readonly status: string;
        readonly authority: string;
        readonly executedVerificationStatus: string;
        readonly capability: string;
      };
      readonly officialGrader: {
        readonly authority: string;
        readonly status: string;
        readonly runtime: {
          readonly containerId: string;
          readonly containerName: string;
          readonly trialName: string;
          readonly runtimeBindingSha256: string;
        };
      };
    };
    await writeRun(runDir, { run_id: "official-grader-handoff-valid" }, { results: [trial] });

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: strictParityManifest()
    });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "passed",
      agentParityTrialCount: 1,
      agentParityInvalidCount: 0,
      agentParityDistinctFingerprints: [handoff.composition.compositionFingerprint],
      agentParityExpectedAlphaFingerprint: handoff.composition.compositionFingerprint,
      agentParityLaunchMissingCount: 0,
      agentParityLaunchInvalidCount: 0,
      agentParityLaunchMismatchCount: 0
    });
    expect(Object.keys(handoff).sort()).toEqual([
      "composition", "deferral", "handoffFingerprint", "officialGrader", "protocol", "release", "run"
    ]);
    expect(Object.keys(handoff.officialGrader.runtime).sort()).toEqual([
      "composeProject", "composeService", "containerId", "containerName",
      "dockerExecutableSha256", "imageId", "networkMode", "protocol",
      "runtimeBindingSha256", "taskBindingSha256", "taskId", "trialName"
    ]);
    expect(handoff).toMatchObject({
      deferral: {
        status: "deferred_to_official_grader",
        authority: "terminal_bench_official_grader_exact_task_runtime/v1",
        executedVerificationStatus: "not-run",
        capability: "isolated_source_dependencies"
      },
      officialGrader: {
        authority: "harbor_terminal_bench_official_grader",
        status: "pending",
        runtime: {
          protocol: "omega-terminal-bench-official-harbor-runtime/v1",
          composeService: "main"
        }
      }
    });
    expect(evidence.trials[0]).toMatchObject({
      isResolved: true,
      agentParityStatus: "present",
      agentParity: {
        protocol: "omega-alpha-parity-official-grader-handoff/v1",
        sharedFingerprint: handoff.composition.compositionFingerprint,
        releaseTaskBindingSha256: handoff.release.taskBindingSha256,
        officialGraderHandoffFingerprint: handoff.handoffFingerprint,
        officialGraderTrialName: handoff.officialGrader.runtime.trialName,
        officialGraderContainerId: handoff.officialGrader.runtime.containerId,
        officialGraderContainerName: handoff.officialGrader.runtime.containerName,
        officialGraderRuntimeBindingSha256: handoff.officialGrader.runtime.runtimeBindingSha256
      },
      parityMode: { attemptCount: 1 }
    });
  });

  it("rejects a handoff whose nested Harbor runtime binding was forged before archival hashing", async () => {
    const runDir = await makeRunDir("omega-official-results-handoff-runtime-binding-");
    await writeRun(runDir, { run_id: "official-grader-handoff-runtime-binding" }, {
      results: [officialGraderHandoffTrial({
        handoffRuntimeBindingSha256: "9".repeat(64)
      })]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: strictParityManifest()
    });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityTrialCount: 0,
      agentParityInvalidCount: 1
    });
    expect(evidence.trials[0]?.agentParity).toBeUndefined();
  });

  it.each([
    ["missing", { omitGraderResult: true }],
    ["failed", { graderStatus: "failed" as const, reward: 1 }]
  ])("does not finalize an official-grader handoff when the Harbor grade is %s", async (_name, overrides) => {
    const runDir = await makeRunDir("omega-official-results-handoff-not-passed-");
    await writeRun(runDir, { run_id: "official-grader-handoff-not-passed" }, {
      results: [officialGraderHandoffTrial(overrides)]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: strictParityManifest()
    });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityTrialCount: 0,
      agentParityInvalidCount: 1
    });
    expect(evidence.trials[0]?.agentParityStatus).toBe("invalid");
    expect(evidence.trials[0]?.agentParity).toBeUndefined();
  });

  it.each([
    ["handoff fingerprint", { handoffFingerprint: "1".repeat(64) }],
    ["grader authority", { authority: "another_official_grader/v1" }],
    ["task identity", { taskId: "another-task" }],
    ["task binding", { taskBindingSha256: "2".repeat(64) }],
    ["trial identity", { trialName: "another-trial" }],
    ["container identity", { containerId: "3".repeat(64) }],
    ["image identity", { imageId: `sha256:${"4".repeat(64)}` }],
    ["runtime binding", { runtimeBindingSha256: "5".repeat(64) }]
  ])("does not finalize a handoff when the official grader %s mismatches", async (_name, mismatch) => {
    const runDir = await makeRunDir("omega-official-results-handoff-mismatch-");
    await writeRun(runDir, { run_id: "official-grader-handoff-mismatch" }, {
      results: [officialGraderHandoffTrial({ graderResultOverrides: mismatch })]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: strictParityManifest()
    });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityTrialCount: 0,
      agentParityInvalidCount: 1
    });
    expect(evidence.trials[0]?.agentParityStatus).toBe("invalid");
    expect(evidence.trials[0]?.agentParity).toBeUndefined();
  });

  it("rejects an official-grader envelope pre-seeded outside the finalizer-owned metadata field", async () => {
    const runDir = await makeRunDir("omega-official-results-handoff-preseeded-");
    const trial = officialGraderHandoffTrial();
    const verifierResult = trial.verifier_result as Record<string, unknown>;
    const metadata = verifierResult.metadata as Record<string, unknown>;
    verifierResult.omega_alpha_parity_official_grader =
      metadata.omega_alpha_parity_official_grader;
    delete verifierResult.metadata;
    await writeHarborRun(runDir, [trial]);

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: strictParityManifest()
    });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityTrialCount: 0,
      agentParityInvalidCount: 1
    });
    expect(evidence.trials[0]?.agentParityStatus).toBe("invalid");
    expect(evidence.trials[0]?.agentParity).toBeUndefined();
  });

  it("rejects duplicate or conflicting embedded grader envelopes", async () => {
    const runDir = await makeRunDir("omega-official-results-handoff-envelope-conflict-");
    const trial = officialGraderHandoffTrial();
    const verifierResult = trial.verifier_result as Record<string, unknown>;
    const metadata = verifierResult.metadata as Record<string, unknown>;
    verifierResult.official_grader_result = {
      ...(metadata.omega_alpha_parity_official_grader as Record<string, unknown>),
      status: "failed"
    };
    await writeHarborRun(runDir, [trial]);

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: strictParityManifest()
    });

    expect(evidence.summary.agentParityStatus).toBe("failed");
    expect(evidence.trials[0]?.agentParityStatus).toBe("invalid");
    expect(evidence.trials[0]?.agentParity).toBeUndefined();
  });

  it("rejects conflicting handoff copies embedded across Harbor and bridge sources", async () => {
    const runDir = await makeRunDir("omega-official-results-handoff-source-conflict-");
    const trial = officialGraderHandoffTrial();
    const conflictingHandoff = JSON.parse(JSON.stringify(
      trial.agent_official_grader_handoff
    )) as Record<string, unknown>;
    conflictingHandoff.handoffFingerprint = "1".repeat(64);
    trial.agent_result = {
      metadata: {
        omega_bridge: {
          agent_official_grader_handoff: conflictingHandoff
        }
      }
    };
    await writeHarborRun(runDir, [trial]);

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: strictParityManifest()
    });

    expect(evidence.summary.agentParityStatus).toBe("failed");
    expect(evidence.trials[0]?.agentParityStatus).toBe("invalid");
    expect(evidence.trials[0]?.agentParity).toBeUndefined();
  });

  it("fails closed on malformed v4 archives and v2 cross-attempt manifests", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-v4-adversarial-");
    const malformed = parityTrial({ currentContract: true, malformedReceipt: true });
    const crossAttempt = parityTrial({ currentContract: true });
    (crossAttempt.alpha_launch_manifest as Record<string, unknown>).release_attempt_id =
      "alpha-release-attempt:other";
    await writeRun(runDir, { run_id: "strict-parity-v4-adversarial" }, {
      results: [malformed, crossAttempt]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityInvalidCount: 1,
      // A launch cannot be trusted when its receipt archive is malformed either.
      agentParityLaunchInvalidCount: 2
    });
    expect(evidence.summary.integrityViolations).toBeGreaterThan(0);
  });

  it("fails closed when a current receipt run does not use the release-bound task", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-v4-task-binding-");
    await writeRun(runDir, { run_id: "strict-parity-v4-task-binding" }, {
      results: [parityTrial({
        currentContract: true,
        taskId: "terminal-bench-task:bound",
        runTaskId: "terminal-bench-task:substituted"
      })]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityInvalidCount: 1,
      agentParityLaunchInvalidCount: 1
    });
  });

  it("fails closed when a current release reference has no SHA-256 task binding", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-v4-task-binding-hash-");
    await writeRun(runDir, { run_id: "strict-parity-v4-task-binding-hash" }, {
      results: [parityTrial({ currentContract: true, taskBindingSha256: "not-a-sha256" })]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityInvalidCount: 1,
      agentParityLaunchInvalidCount: 1
    });
  });

  it("accepts a valid strict one-trial alpha-parity receipt without treating it as the grade", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-valid-");
    await writeRun(runDir, { run_id: "strict-parity-valid" }, { results: [parityTrial()] });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "passed",
      agentParityTrialCount: 1,
      agentParityMissingCount: 0,
      agentParityDistinctFingerprints: [parityFingerprint],
      agentParityExpectedAlphaFingerprint: parityFingerprint,
      agentParityExpectedAlphaFingerprintConsistent: true,
      agentParityAttemptCount: 1,
      agentParityAttemptCountViolations: 0,
      agentParityBenchmarkSideExtraViolations: 0,
      agentParityLaunchMissingCount: 0,
      agentParityLaunchInvalidCount: 0,
      agentParityLaunchMismatchCount: 0
    });
    expect(evidence.trials[0]).toMatchObject({
      isResolved: true,
      agentParityStatus: "present",
      agentParity: { profileId: "alpha-parity-v1", sharedFingerprint: parityFingerprint },
      parityMode: { attemptCount: 1 }
    });
    expect(evidence.integrity.agentParity).toEqual({ required: true, status: "passed" });
  });

  it("fails closed when a strict parity trial has no receipt", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-missing-");
    await writeRun(runDir, { run_id: "strict-parity-missing" }, {
      results: [{ task_id: "parity-task", trial_name: "parity-trial", is_resolved: true }]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityTrialCount: 0,
      agentParityMissingCount: 1
    });
    expect(evidence.summary.integrityViolations).toBeGreaterThan(0);
  });

  it("fails closed when the standard alpha launch attestation is missing or mismatches the canonical receipt", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-launch-");
    const missing = parityTrial();
    delete missing.alpha_launch_manifest;
    const mismatched = parityTrial();
    (mismatched.alpha_launch_manifest as Record<string, unknown>).shared_fingerprint = "d".repeat(64);
    await writeRun(runDir, { run_id: "strict-parity-launch" }, { results: [missing, mismatched] });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityLaunchMissingCount: 1,
      agentParityLaunchMismatchCount: 1
    });
  });

  it("fails closed when the recorded Harbor command no longer agrees with the standard alpha launch contract", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-command-");
    await writeRun(runDir, { run_id: "strict-parity-command" }, { results: [parityTrial()] });
    const manifest = strictParityManifest();
    const command = manifest.command.filter((entry) => entry !== "--agent-import-path" && entry !== "omega_tb_agent:OmegaTerminalBenchAgent");

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: { ...manifest, command }
    });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityLaunchMismatchCount: 1
    });
  });

  it("fails closed when the recorded alpha command requests a bridge retry", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-retry-command-");
    await writeRun(runDir, { run_id: "strict-parity-retry-command" }, { results: [parityTrial()] });
    const manifest = strictParityManifest();
    const command = [...manifest.command, "--agent-kwarg", "omega_code_worker_process_retry_count=1"];

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: { ...manifest, command }
    });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityLaunchMismatchCount: 1
    });
  });

  it("fails closed when strict trials emit more than one parity fingerprint", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-fingerprints-");
    await writeRun(runDir, { run_id: "strict-parity-fingerprints" }, {
      results: [
        parityTrial(),
        { ...parityTrial({ fingerprint: "d".repeat(64) }), task_id: "parity-task-two", trial_name: "parity-trial-two" }
      ]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary.agentParityStatus).toBe("failed");
    expect(evidence.summary.agentParityDistinctFingerprints).toEqual([parityFingerprint, "d".repeat(64)]);
    expect(evidence.summary.agentParityExpectedAlphaFingerprintConsistent).toBe(false);
  });

  it("fails closed when strict parity declares a non-alpha profile or multiple attempts", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-profile-attempt-");
    await writeRun(runDir, { run_id: "strict-parity-profile-attempt" }, {
      results: [parityTrial({ profileId: "other-profile", attemptCount: 2 })]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityAttemptCount: 2,
      agentParityAttemptCountViolations: 1
    });
  });

  it("fails closed when a strict receipt declares benchmark-side process retry", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-extra-");
    await writeRun(runDir, { run_id: "strict-parity-extra" }, {
      results: [parityTrial({ benchmarkSide: { process_retry: true } })]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest: strictParityManifest() });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "failed",
      agentParityBenchmarkSideExtraViolations: 1
    });
  });

  it("keeps a legacy run compatible when no parity kwarg was requested", async () => {
    const runDir = await makeRunDir("omega-official-results-parity-legacy-");
    await writeRun(runDir, { run_id: "legacy-no-parity" }, {
      results: [{ task_id: "legacy-task", trial_name: "legacy-trial", is_resolved: true }]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary).toMatchObject({
      agentParityStatus: "not_requested",
      agentParityTrialCount: 0,
      agentParityMissingCount: 0,
      agentParityInvalidCount: 0,
      agentParityAttemptCountViolations: 0,
      agentParityBenchmarkSideExtraViolations: 0
    });
    expect(evidence.integrity.agentParity).toEqual({ required: false, status: "not_requested" });
  });
});

describe("official results: pass@k aggregation", () => {
  it("computes the unbiased pass@k estimator averaged across tasks (exact values)", async () => {
    const runDir = await makeRunDir("omega-official-results-passatk-");
    // Two tasks, five attempts each: task A resolves 1/5, task B resolves 0/5.
    // minAttempts = 5 -> kValues {2, 4, 5}. Estimator means:
    //   k=2 -> (0.4 + 0)/2 = 0.2 ; k=4 -> (0.8 + 0)/2 = 0.4 ; k=5 -> (1 + 0)/2 = 0.5
    const results: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 5; i += 1) {
      results.push({ task_id: "task-a", trial_name: `a-${i}`, is_resolved: i === 0 });
      results.push({ task_id: "task-b", trial_name: `b-${i}`, is_resolved: false });
    }
    await writeRun(runDir, { run_id: "passatk-run" }, { results });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(Object.keys(evidence.summary.passAtK).sort()).toEqual(["2", "4", "5"]);
    expect(evidence.summary.passAtK["2"]).toBeCloseTo(0.2, 12);
    expect(evidence.summary.passAtK["4"]).toBeCloseTo(0.4, 12);
    expect(evidence.summary.passAtK["5"]).toBeCloseTo(0.5, 12);
    expect(evidence.summary.totalTrials).toBe(10);
    expect(evidence.summary.resolvedTrials).toBe(1);
  });

  it("prefers an explicit pass_at_k payload over the computed estimate, dropping non-finite entries", async () => {
    const runDir = await makeRunDir("omega-official-results-passatk-explicit-");
    // The SUMMARY pass@k is read from results.json (`pass_at_k`), while metadata.passAtK
    // is read independently from run_metadata.json. Exercise both source paths.
    // NOTE: a JS NaN is not representable in JSON (JSON.stringify turns it into null),
    // so the only non-finite case reachable from an on-disk results file is a non-number
    // value such as a string, which `readPassAtK` drops. Explicit null is kept.
    await writeRun(
      runDir,
      { run_id: "explicit-passatk", pass_at_k: { "10": 0.99 } },
      {
        pass_at_k: { "1": 0.42, "5": null, "10": "nope" },
        results: [{ task_id: "t", trial_name: "t1", is_resolved: true }]
      }
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    // Summary uses the results.json payload verbatim (overriding the single-trial computed value):
    // numeric kept, explicit null kept, string ("nope") dropped.
    expect(evidence.summary.passAtK).toEqual({ "1": 0.42, "5": null });
    // Metadata pass@k comes from run_metadata.json, a distinct source.
    expect(evidence.metadata.passAtK).toEqual({ "10": 0.99 });
  });
});

describe("official results: malformed / partial payloads are handled without crashing", () => {
  it("throws a clear error when results.json has no results array", async () => {
    const runDir = await makeRunDir("omega-official-results-noarray-");
    await writeRun(runDir, { run_id: "no-array" }, { not_results: [] });
    await expect(importTerminalBenchOfficialRunEvidence({ runDir })).rejects.toThrow(/missing results array/i);
  });

  it("throws when run metadata is missing run_id", async () => {
    const runDir = await makeRunDir("omega-official-results-norunid-");
    await writeRun(runDir, { dataset_name: "terminal-bench" }, { results: [] });
    await expect(importTerminalBenchOfficialRunEvidence({ runDir })).rejects.toThrow(/run_id/i);
  });

  it("handles an empty results array: zero trials, accuracy 0, empty pass@k, no crash", async () => {
    const runDir = await makeRunDir("omega-official-results-empty-");
    await writeRun(runDir, { run_id: "empty-run" }, { results: [] });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.summary.totalTrials).toBe(0);
    expect(evidence.summary.resolvedTrials).toBe(0);
    expect(evidence.summary.accuracy).toBe(0);
    expect(evidence.summary.passAtK).toEqual({});
    expect(evidence.summary.failureModeCounts).toEqual({});
    expect(evidence.summary.totalInputTokens).toBe(0);
    expect(evidence.summary.totalOutputTokens).toBe(0);
  });

  it("tolerates a partial trial with no resolution signal: isResolved null, synthesized ids, unknown failure mode", async () => {
    const runDir = await makeRunDir("omega-official-results-partial-");
    await writeRun(
      runDir,
      { run_id: "partial-run" },
      { results: [{}, { task_id: "has-id" }] }
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials).toHaveLength(2);
    // empty object -> synthesized task id and trial name, null resolution, unknown failure mode
    expect(evidence.trials[0]?.taskId).toBe("unknown-task-0");
    expect(evidence.trials[0]?.trialName).toBe("trial-1");
    expect(evidence.trials[0]?.isResolved).toBeNull();
    expect(evidence.trials[0]?.failureMode).toBe("unknown");
    expect(evidence.trials[1]?.taskId).toBe("has-id");
    // null resolution counts as neither resolved nor (for the win-count) resolved
    expect(evidence.summary.resolvedTrials).toBe(0);
    expect(evidence.summary.unresolvedTrials).toBe(2);
    // null-resolution trials still appear among unresolved task ids
    expect(evidence.summary.unresolvedTaskIds).toEqual(["has-id", "unknown-task-0"]);
  });
});

describe("official results: Harbor artifact trust boundary", () => {
  it("prefers canonical per-trial Harbor results over a conflicting legacy results.json shadow", async () => {
    const runDir = await makeRunDir("omega-official-results-harbor-shadow-");
    await writeHarborRun(runDir, [{
      task_name: "canonical-task",
      trial_name: "canonical-trial",
      is_resolved: true
    }]);
    await writeRun(runDir, { run_id: "legacy-shadow" }, {
      results: [{
        task_id: "forged-shadow-task",
        trial_name: "forged-shadow-trial",
        is_resolved: false
      }]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: harborManifestForRun(runDir)
    });

    expect(evidence.resultsPath).toBe(path.join(runDir, "result.json"));
    expect(evidence.trials).toHaveLength(1);
    expect(evidence.trials[0]).toMatchObject({
      taskId: "canonical-task",
      trialName: "canonical-trial",
      isResolved: true
    });
    expect(JSON.stringify(evidence)).not.toContain("forged-shadow-task");
  });

  it("rejects a symlinked canonical Harbor trial result", async () => {
    const runDir = await makeRunDir("omega-official-results-harbor-symlink-");
    await writeHarborRun(runDir, [{
      task_name: "symlink-task",
      trial_name: "symlink-trial",
      is_resolved: true
    }]);
    const trialResultPath = path.join(runDir, "canonical-trial-1", "result.json");
    const targetPath = path.join(runDir, "canonical-trial-1", "result-target.json");
    await rename(trialResultPath, targetPath);
    await symlink(targetPath, trialResultPath);

    await expect(importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: harborManifestForRun(runDir)
    })).rejects.toThrow(/untrusted official result artifact|symlink/i);
  });

  it("rejects a hard-linked canonical Harbor trial result", async () => {
    const runDir = await makeRunDir("omega-official-results-harbor-hardlink-");
    await writeHarborRun(runDir, [{
      task_name: "hardlink-task",
      trial_name: "hardlink-trial",
      is_resolved: true
    }]);
    const trialResultPath = path.join(runDir, "canonical-trial-1", "result.json");
    const sourcePath = path.join(runDir, "canonical-trial-1", "result-source.json");
    await rename(trialResultPath, sourcePath);
    await link(sourcePath, trialResultPath);

    await expect(importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: harborManifestForRun(runDir)
    })).rejects.toThrow(/regular single-link file/i);
  });

  it("rejects a non-regular canonical Harbor trial result", async () => {
    const runDir = await makeRunDir("omega-official-results-harbor-non-regular-");
    await writeHarborRun(runDir, [{
      task_name: "non-regular-task",
      trial_name: "non-regular-trial",
      is_resolved: true
    }]);
    const trialResultPath = path.join(runDir, "canonical-trial-1", "result.json");
    await rename(trialResultPath, path.join(runDir, "canonical-trial-1", "result-source.json"));
    await mkdir(trialResultPath);

    await expect(importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: harborManifestForRun(runDir)
    })).rejects.toThrow(/regular single-link file/i);
  });

  it("rejects a group- or world-writable canonical Harbor artifact", async () => {
    const runDir = await makeRunDir("omega-official-results-harbor-writable-");
    await writeHarborRun(runDir, [{
      task_name: "writable-task",
      trial_name: "writable-trial",
      is_resolved: true
    }]);
    await chmod(path.join(runDir, "canonical-trial-1", "result.json"), 0o666);

    await expect(importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: harborManifestForRun(runDir)
    })).rejects.toThrow(/group- or world-writable/i);
  });

  it("rejects duplicate canonical Harbor trial identities", async () => {
    const runDir = await makeRunDir("omega-official-results-harbor-duplicate-");
    await writeHarborRun(runDir, [
      {
        task_name: "task-a",
        trial_name: "duplicate-trial",
        is_resolved: true
      },
      {
        task_name: "task-b",
        trial_name: "duplicate-trial",
        is_resolved: false
      }
    ]);

    await expect(importTerminalBenchOfficialRunEvidence({
      runDir,
      manifest: harborManifestForRun(runDir)
    })).rejects.toThrow(/duplicate official Harbor trial artifact identity/i);
  });

  it("rejects a parent-directory swap while a canonical Harbor result is being read", async () => {
    const runDir = await makeRunDir("omega-official-results-harbor-path-swap-");
    await writeHarborRun(runDir, [{
      task_name: "path-swap-task",
      trial_name: "path-swap-trial",
      is_resolved: true
    }]);
    const trialDir = path.join(runDir, "canonical-trial-1");
    const movedTrialDir = path.join(runDir, "canonical-trial-1-original");
    const sampleHandle = await open(path.join(trialDir, "result.json"), "r");
    const fileHandlePrototype = Object.getPrototypeOf(sampleHandle) as {
      readFile: (options?: unknown) => Promise<string>;
    };
    await sampleHandle.close();
    const originalReadFile = fileHandlePrototype.readFile;
    let swapped = false;
    const readFileSpy = vi.spyOn(fileHandlePrototype, "readFile").mockImplementation(async function (this: {
      readFile: (options?: unknown) => Promise<string>;
    }, options?: unknown): Promise<string> {
      const content = await originalReadFile.call(this, options);
      if (!swapped && content.includes('"trial_name":"path-swap-trial"')) {
        swapped = true;
        await rename(trialDir, movedTrialDir);
        await mkdir(trialDir);
        await writeFile(path.join(trialDir, "result.json"), content, "utf8");
      }
      return content;
    });
    try {
      await expect(importTerminalBenchOfficialRunEvidence({
        runDir,
        manifest: harborManifestForRun(runDir)
      })).rejects.toThrow(/changed while it was read|parent changed/i);
    } finally {
      readFileSpy.mockRestore();
    }
  });
});

describe("official results: instruction redaction + hashing", () => {
  it("represents the private instruction only by sha256 + char count, never in cleartext", async () => {
    const runDir = await makeRunDir("omega-official-results-redact-");
    const instruction = "PRIVATE-BENCHMARK-INSTRUCTION: build a parser for vocab.bpe";
    await writeRun(
      runDir,
      { run_id: "redact-run" },
      { results: [{ task_id: "redact-task", trial_name: "t1", instruction, is_resolved: true }] }
    );

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    const trial = evidence.trials[0]!;
    expect(trial.instructionSha256).toBe(hashStrings([instruction]));
    expect(trial.instructionChars).toBe(instruction.length);
    // The redaction contract: the cleartext instruction must not survive into the evidence object.
    expect(JSON.stringify(evidence)).not.toContain(instruction);
    expect(JSON.stringify(evidence)).not.toContain("PRIVATE-BENCHMARK-INSTRUCTION");
    // Integrity flags assert the anti-leak posture.
    expect(evidence.integrity.instructionsRedacted).toBe(true);
    expect(evidence.integrity.benchmarkPrivate).toBe(true);
    expect(evidence.summary.benchmarkPrivate).toBe(true);
  });

  it("redacts provider-bearing manifest values before attaching the manifest to evidence", async () => {
    const runDir = await makeRunDir("omega-official-results-manifest-secret-");
    const secret = "provider-secret-must-not-survive";
    await writeRun(
      runDir,
      { run_id: "manifest-secret-run" },
      { results: [{ task_id: "task-a", trial_name: "trial-a", is_resolved: true }] }
    );
    const manifest = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: "harbor",
      agent: "oracle",
      dataset: "terminal-bench@2.0",
      outputPath: path.dirname(runDir),
      jobName: path.basename(runDir),
      runnerEnv: [`OPENAI_API_KEY=${secret}`],
      agentEnv: [`ANTHROPIC_API_KEY=${secret}`],
      agentKwargs: [`provider_token=${secret}`]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir, manifest });

    expect(JSON.stringify(evidence)).not.toContain(secret);
    expect(evidence.manifest?.runnerEnv).toEqual(["OPENAI_API_KEY=<redacted>"]);
    expect(evidence.manifest?.agentEnv).toEqual(["ANTHROPIC_API_KEY=<redacted>"]);
    expect(evidence.manifest?.agentKwargs).toEqual(["provider_token=<redacted>"]);
  });
});

describe("official results: imported sanitizer host verification", () => {
  it("accepts persisted sanitizer verification only with the exact coherent host evidence", async () => {
    const runDir = await makeRunDir("omega-official-results-sanitizer-host-valid-");
    await writeRun(runDir, { run_id: "sanitizer-host-valid" }, {
      results: [bridgeVerificationTrial(sanitizerInstruction, passingSanitizerHostVerification())]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({
      status: "passed",
      passed: true,
      hostVerification: {
        profileId: sanitizerProfile.id,
        commandSha256: terminalBenchBridgeVerificationCommandSha256(sanitizerProfile.command),
        executed: true,
        passed: true,
        exitCode: 0,
        timedOut: false,
        outputPreview: "OMEGA_HOST_HTML_SANITIZER_PROFILE: PASS clean=3 xss=7 filter=/app/filter.py"
      }
    });
  });

  it("rejects persisted sanitizer verification with omitted or forged host evidence", async () => {
    const cases: ReadonlyArray<readonly [string, Record<string, unknown> | undefined, string]> = [
      ["omitted", undefined, "hostVerificationMissing"],
      ["profile", passingSanitizerHostVerification({ profile_id: "agent-authored-subset/v1" }), "hostVerificationProfileMismatch"],
      ["command", passingSanitizerHostVerification({ command_sha256: "a".repeat(64) }), "hostVerificationCommandMismatch"],
      ["exit", passingSanitizerHostVerification({ exit_code: 1 }), "hostVerificationExitCode"],
      ["timeout", passingSanitizerHostVerification({ timed_out: true }), "hostVerificationTimedOut"],
      ["marker", passingSanitizerHostVerification({ output_preview: "verification complete" }), "hostVerificationOutputMismatch"]
    ];
    const runDir = await makeRunDir("omega-official-results-sanitizer-host-forgery-");
    await writeRun(runDir, { run_id: "sanitizer-host-forgery" }, {
      results: cases.map(([name, hostVerification]) => ({
        ...bridgeVerificationTrial(sanitizerInstruction, hostVerification),
        task_id: `bridge-verification-${name}`,
        trial_name: `bridge-verification-${name}`
      }))
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    for (const [name, , missingField] of cases) {
      const verification = evidence.trials.find((trial) => trial.taskId === `bridge-verification-${name}`)?.bridgeVerification;
      expect(verification).toMatchObject({ passed: false, status: "missing" });
      expect(verification?.missingFields).toContain(missingField);
    }
  });

  it("accepts persisted bridge proof only when its command output matches the Harbor-captured execution", async () => {
    const runDir = await makeRunDir("omega-official-results-generic-bridge-verification-");
    await writeRun(runDir, { run_id: "generic-bridge-verification" }, {
      results: [bridgeVerificationTrial("Render Markdown as HTML.")]
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "passed", passed: true });
    expect(evidence.trials[0]?.bridgeVerification?.hostVerification).toBeUndefined();
  });

  it("imports trusted terminal proof from the production Harbor code-worker sidecar", async () => {
    const runDir = await makeRunDir("omega-official-results-production-sidecar-");
    const fixture = await writeProductionHarborProofFixture(runDir);

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: [],
      executedCommand: {
        commandSha256: terminalBenchBridgeVerificationCommandSha256("python3 /tmp/omega_probe_production.py"),
        exitCode: 0,
        timedOut: false
      }
    });
    expect(evidence.trials[0]?.bridgeMetadataPath).toBe(path.join(fixture.agentDir, "omega-bridge.meta.json"));
  });

  it("accepts a verifier retry only when its final trusted execution passes", async () => {
    const runDir = await makeRunDir("omega-official-results-production-sidecar-verifier-retry-");
    const fixture = await writeProductionHarborProofFixture(runDir);
    const sidecar = JSON.parse(await readFile(fixture.sidecarPath, "utf8")) as Record<string, unknown>;
    const command = "python3 /tmp/omega_probe_production.py";
    sidecar.toolResults = [
      productionTerminalExecToolResult({
        command,
        observedOutput: "production contract probe: FAIL cases=6",
        exitCode: 1
      }),
      productionTerminalExecToolResult({
        command,
        observedOutput: "production contract probe: PASS cases=7"
      })
    ];
    await writeFile(fixture.sidecarPath, JSON.stringify(sidecar), "utf8");

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: []
    });
  });

  it("recomputes stale bridge metadata from canonical final content and trusted commands", async () => {
    const runDir = await makeRunDir("omega-official-results-production-stale-proof-");
    const command = "python3 /tmp/omega_probe_production.py";
    const observedOutput = "production contract probe: PASS cases=7";
    const proof = {
      protocol: "omega-terminal-bench-bridge-verification/v0",
      status: "verified",
      verificationCommand: command,
      verificationCommandExecuted: true,
      observedOutput,
      assetGrounding: "Task-specified production contract and /app implementation.",
      notStubReason: "The implementation uses actual inputs and the independent probe verified seven concrete contract cases."
    };
    await writeProductionHarborProofFixture(runDir, {
      command,
      observedOutput,
      bridgeVerificationOverride: {
        protocol: "omega-terminal-bench-bridge-verification/v0",
        status: "missing",
        passed: false,
        missingFields: ["verificationCommand", "observedOutput", "assetGrounding", "notStubReason"]
      },
      bridgeContent: `${JSON.stringify(proof, null, 2)}\nDONE`
    });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({
      status: "passed",
      passed: true,
      missingFields: [],
      verificationCommand: command,
      observedOutput
    });
  });

  it("rejects a passed verifier followed by another trusted terminal command", async () => {
    const runDir = await makeRunDir("omega-official-results-production-sidecar-post-proof-command-");
    const fixture = await writeProductionHarborProofFixture(runDir);
    const sidecar = JSON.parse(await readFile(fixture.sidecarPath, "utf8")) as Record<string, unknown>;
    sidecar.toolResults = [
      productionTerminalExecToolResult({
        command: "python3 /tmp/omega_probe_production.py",
        observedOutput: "production contract probe: PASS cases=7"
      }),
      productionTerminalExecToolResult({
        command: "touch /app/changed-after-verification",
        observedOutput: ""
      })
    ];
    await writeFile(fixture.sidecarPath, JSON.stringify(sidecar), "utf8");

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "missing", passed: false });
    expect(evidence.trials[0]?.bridgeVerification?.missingFields).toContain("executedCommandNotInHarborResult");
  });

  it("derives a CLI-safe, trial-bound official code-worker session id", () => {
    const sessionId = terminalBenchOfficialCodeWorkerSessionId("Production Proof__Trial 42/unsafe");

    expect(sessionId).toMatch(/^omega-tb-production-proof-trial-42-unsafe-[0-9a-f]{16}$/);
    expect(terminalBenchOfficialCodeWorkerSessionId("Production Proof__Trial 42/unsafe")).toBe(sessionId);
    expect(terminalBenchOfficialCodeWorkerSessionId("Production Proof__Trial 43/unsafe")).not.toBe(sessionId);
  });

  it("rejects replayed, fabricated, or incomplete sidecar run identities", async () => {
    const identityFields: readonly CodeWorkerIdentityField[] = [
      "runId",
      "traceId",
      "sessionId",
      "agentId",
      "providerId"
    ];

    for (const identityField of identityFields) {
      for (const identityLocation of ["reference", "sidecar"] as const) {
        const runDir = await makeRunDir(`omega-official-results-sidecar-missing-${identityLocation}-${identityField}-`);
        const identity = { [identityField]: undefined } as Partial<Record<CodeWorkerIdentityField, string | undefined>>;
        await writeProductionHarborProofFixture(runDir, {
          ...(identityLocation === "reference" ? { referenceIdentity: identity } : { sidecarIdentity: identity })
        });

        const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

        expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "missing", passed: false });
        expect(evidence.trials[0]?.bridgeVerification?.missingFields).toContain("executedCommandNotInHarborResult");
      }
    }

    const replayRunDir = await makeRunDir("omega-official-results-sidecar-replay-");
    await writeProductionHarborProofFixture(replayRunDir, {
      sidecarIdentity: { traceId: "trace_replayed_from_another_run" }
    });
    const replayEvidence = await importTerminalBenchOfficialRunEvidence({ runDir: replayRunDir });
    expect(replayEvidence.trials[0]?.bridgeVerification?.missingFields).toContain("executedCommandNotInHarborResult");
  });

  it("rejects a byte-for-byte replayed sidecar and reference from a prior Harbor trial", async () => {
    const priorRunDir = await makeRunDir("omega-official-results-sidecar-prior-trial-");
    const priorTrialName = "production-proof__prior-random-harbor-trial";
    const prior = await writeProductionHarborProofFixture(priorRunDir, {
      trialName: priorTrialName,
      sidecarReference: "omega-tb-result.json.code-worker.json"
    });
    const currentRunDir = await makeRunDir("omega-official-results-sidecar-current-trial-");
    const currentTrialName = "production-proof__current-random-harbor-trial";
    const current = await writeProductionHarborProofFixture(currentRunDir, {
      trialName: currentTrialName,
      sidecarReference: "omega-tb-result.json.code-worker.json"
    });
    const priorMeta = await readFile(path.join(prior.agentDir, "omega-bridge.meta.json"));
    const priorResult = await readFile(path.join(prior.agentDir, "omega-tb-result.json"));
    const priorSidecar = await readFile(prior.sidecarPath);
    await writeFile(path.join(current.agentDir, "omega-bridge.meta.json"), priorMeta);
    await writeFile(path.join(current.agentDir, "omega-tb-result.json"), priorResult);
    await writeFile(current.sidecarPath, priorSidecar);

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir: currentRunDir });

    expect(evidence.trials[0]?.trialName).toBe(currentTrialName);
    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "missing", passed: false });
    expect(evidence.trials[0]?.bridgeVerification?.missingFields).toContain("executedCommandNotInHarborResult");
  });

  it("rejects a sidecar changed while its trusted file descriptor is being read", async () => {
    const runDir = await makeRunDir("omega-official-results-sidecar-in-place-mutation-");
    const fixture = await writeProductionHarborProofFixture(runDir);
    const statHandle = await open(fixture.sidecarPath, "r");
    const sidecarStat = await statHandle.stat();
    await statHandle.close();
    const sampleHandle = await open(fixture.sidecarPath, "r");
    const fileHandlePrototype = Object.getPrototypeOf(sampleHandle) as {
      readFile: (options?: unknown) => Promise<string>;
    };
    await sampleHandle.close();
    const originalReadFile = fileHandlePrototype.readFile;
    let mutated = false;
    const readFileSpy = vi.spyOn(fileHandlePrototype, "readFile").mockImplementation(async function (this: {
      stat: () => Promise<{ readonly dev: number; readonly ino: number }>;
    }, ...args: [unknown?]): Promise<string> {
      const currentStat = await this.stat();
      if (!mutated && currentStat.dev === sidecarStat.dev && currentStat.ino === sidecarStat.ino) {
        mutated = true;
        await writeFile(fixture.sidecarPath, `${await readFile(fixture.sidecarPath, "utf8")} `, "utf8");
      }
      return originalReadFile.apply(this, args);
    });
    try {
      const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });
      expect(mutated).toBe(true);
      expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "missing", passed: false });
      expect(evidence.trials[0]?.bridgeVerification?.missingFields).toContain("executedCommandNotInHarborResult");
    } finally {
      readFileSpy.mockRestore();
    }
  });

  it("treats redacted and truncated command previews as display-only", async () => {
    const cases = [
      {
        label: "redacted",
        command: "python3 /tmp/omega_probe_production.py --token=sk_live_production_secret",
        preview: "python3 /tmp/omega_probe_production.py --token=[redacted]"
      },
      {
        label: "truncated",
        command: `python3 /tmp/omega_probe_production.py --cases=${"contract-case,".repeat(40)}`,
        preview: "python3 /tmp/omega_probe_production.py --cases=contract-case,contract-case\n[omega truncated 500 chars]"
      }
    ] as const;

    for (const testCase of cases) {
      const runDir = await makeRunDir(`omega-official-results-${testCase.label}-preview-`);
      await writeProductionHarborProofFixture(runDir, {
        command: testCase.command,
        commandPreview: testCase.preview
      });

      const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

      expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "passed", passed: true });
      expect(evidence.trials[0]?.bridgeVerification?.missingFields).not.toEqual(expect.arrayContaining([
        "executedCommandPreviewHashMismatch",
        "harborCommandPreviewHashMismatch"
      ]));
    }
  });

  it("rejects traversal, external, and symlinked code-worker sidecar paths", async () => {
    const traversalRunDir = await makeRunDir("omega-official-results-sidecar-traversal-");
    const traversalPayload = path.join(traversalRunDir, "production-proof__abc123", "payload.json");
    await writeProductionHarborProofFixture(traversalRunDir, {
      sidecarReference: "../payload.json",
      sidecarFilePath: traversalPayload
    });

    const externalRunDir = await makeRunDir("omega-official-results-sidecar-external-run-");
    const externalDir = await makeRunDir("omega-official-results-sidecar-external-payload-");
    await writeProductionHarborProofFixture(externalRunDir, {
      sidecarReference: path.join(externalDir, "outside.json"),
      sidecarFilePath: path.join(externalDir, "outside.json")
    });

    const symlinkRunDir = await makeRunDir("omega-official-results-sidecar-symlink-");
    const symlinkTarget = path.join(symlinkRunDir, "production-proof__abc123", "agent", "payload.json");
    const symlinkFixture = await writeProductionHarborProofFixture(symlinkRunDir, {
      sidecarReference: "linked.code-worker.json",
      sidecarFilePath: symlinkTarget
    });
    await symlink(symlinkTarget, path.join(symlinkFixture.agentDir, "linked.code-worker.json"));

    for (const runDir of [traversalRunDir, externalRunDir, symlinkRunDir]) {
      const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });
      expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "missing", passed: false });
      expect(evidence.trials[0]?.bridgeVerification?.missingFields).toContain("executedCommandNotInHarborResult");
    }
  });

  it("rejects hard-linked sidecars before using their terminal command evidence", async () => {
    const runDir = await makeRunDir("omega-official-results-sidecar-hard-link-");
    const sourcePath = path.join(runDir, "production-proof__abc123", "agent", "sidecar-source.json");
    const fixture = await writeProductionHarborProofFixture(runDir, {
      sidecarReference: "linked.code-worker.json",
      sidecarFilePath: sourcePath
    });
    await link(sourcePath, path.join(fixture.agentDir, "linked.code-worker.json"));

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "missing", passed: false });
    expect(evidence.trials[0]?.bridgeVerification?.missingFields).toContain("executedCommandNotInHarborResult");
  });

  it("keeps forged sidecar-backed hash, output, exit, and timeout claims fail-closed", async () => {
    const cases: ReadonlyArray<readonly [string, ProductionHarborProofFixtureOptions, string]> = [
      ["hash", { proofCommandSha256: "f".repeat(64) }, "executedCommandHashMismatch"],
      ["output", { claimedOutput: "forged production proof: PASS cases=99" }, "executedCommandOutputNotInHarborResult"],
      ["exit", { proofExitCode: 1 }, "executedCommandExitCode"],
      ["timeout", { proofTimedOut: true }, "executedCommandTimedOut"]
    ];

    for (const [label, options, missingField] of cases) {
      const runDir = await makeRunDir(`omega-official-results-sidecar-forged-${label}-`);
      await writeProductionHarborProofFixture(runDir, options);

      const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

      expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "missing", passed: false });
      expect(evidence.trials[0]?.bridgeVerification?.missingFields).toContain(missingField);
    }
  });

  it("fails closed for passed imported proofs without executed-command evidence or captured output", async () => {
    const runDir = await makeRunDir("omega-official-results-missing-execution-evidence-");
    const missingCommand = bridgeVerificationTrial("Render Markdown as HTML.");
    const missingOutput = bridgeVerificationTrial("Render Markdown as HTML.");
    delete (missingCommand.bridge_verification as Record<string, unknown>).executed_command;
    delete ((missingOutput.bridge_verification as Record<string, unknown>).executed_command as Record<string, unknown>).output_preview;
    await writeRun(runDir, { run_id: "missing-execution-evidence" }, { results: [missingCommand, missingOutput] });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification?.missingFields).toContain("executedCommandMissing");
    expect(evidence.trials[1]?.bridgeVerification?.missingFields).toContain("executedCommandOutputMissing");
    expect(evidence.trials.every((trial) => trial.bridgeVerification?.passed === false)).toBe(true);
  });

  it("rejects a proof whose self-reported matching output is not in Harbor's captured command result", async () => {
    const runDir = await makeRunDir("omega-official-results-forged-observed-output-");
    const trial = bridgeVerificationTrial("Render Markdown as HTML.");
    const bridgeVerification = trial.bridge_verification as Record<string, unknown>;
    const forgedOutput = "all required behavior: PASS";
    bridgeVerification.observed_output = forgedOutput;
    (bridgeVerification.executed_command as Record<string, unknown>).output_preview = forgedOutput;
    await writeRun(runDir, { run_id: "forged-observed-output" }, { results: [trial] });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification).toMatchObject({ status: "missing", passed: false });
    expect(evidence.trials[0]?.bridgeVerification?.missingFields).toEqual(expect.arrayContaining([
      "executedCommandOutputNotInHarborResult",
      "observedOutputNotInHarborResult"
    ]));
  });

  it("rejects passed proof when its claimed command failed or timed out", async () => {
    const runDir = await makeRunDir("omega-official-results-failed-execution-evidence-");
    const failed = bridgeVerificationTrial("Render Markdown as HTML.");
    const timedOut = bridgeVerificationTrial("Render Markdown as HTML.");
    (failed.bridge_verification as Record<string, unknown>).executed_command = {
      ...((failed.bridge_verification as Record<string, unknown>).executed_command as Record<string, unknown>),
      exit_code: 1
    };
    (timedOut.bridge_verification as Record<string, unknown>).executed_command = {
      ...((timedOut.bridge_verification as Record<string, unknown>).executed_command as Record<string, unknown>),
      timed_out: true
    };
    await writeRun(runDir, { run_id: "failed-execution-evidence" }, { results: [failed, timedOut] });

    const evidence = await importTerminalBenchOfficialRunEvidence({ runDir });

    expect(evidence.trials[0]?.bridgeVerification?.missingFields).toContain("executedCommandExitCode");
    expect(evidence.trials[1]?.bridgeVerification?.missingFields).toContain("executedCommandTimedOut");
    expect(evidence.trials.every((trial) => trial.bridgeVerification?.passed === false)).toBe(true);
  });
});

describe("official results: Harbor manifest/job identity", () => {
  it("accepts a matching Harbor config and fails closed on config identity drift", async () => {
    const outputPath = await makeRunDir("omega-official-harbor-identity-");
    const jobName = "omega-resumable-job";
    const jobPath = path.join(outputPath, jobName);
    await mkdir(jobPath);
    const manifest = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: "harbor",
      agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
      model: "openai/gpt-5",
      dataset: "terminal-bench@2.0",
      outputPath,
      jobName,
      taskIds: ["task-a"],
      nAttempts: 5,
      nConcurrent: 2
    });
    const configPath = path.join(jobPath, "config.json");
    const matchingConfig = {
      job_name: jobName,
      jobs_dir: outputPath,
      n_attempts: 5,
      n_concurrent_trials: 2,
      agents: [{ import_path: manifest.agentImportPath, model_name: manifest.model }],
      datasets: [{
        name: manifest.datasetName,
        version: manifest.datasetVersion,
        task_names: ["task-a"]
      }]
    };
    await writeFile(configPath, JSON.stringify(matchingConfig), "utf8");

    await expect(validateTerminalBenchOfficialHarborJob({ manifest, jobPath })).resolves.toEqual({
      jobPath,
      configPath,
      jobName
    });

    await writeFile(configPath, JSON.stringify({
      ...matchingConfig,
      job_name: "provider-secret-should-not-be-echoed"
    }), "utf8");
    let mismatch = "";
    try {
      await validateTerminalBenchOfficialHarborJob({ manifest, jobPath });
    } catch (error) {
      mismatch = error instanceof Error ? error.message : String(error);
    }
    expect(mismatch).toMatch(/manifest\/job mismatch.*config\.job_name/i);
    expect(mismatch).not.toContain("provider-secret-should-not-be-echoed");
  });

  it("accepts a source-locked local dataset config without a registry identity", async () => {
    const outputPath = await makeRunDir("omega-official-harbor-local-identity-");
    const datasetPath = await makeRunDir("omega-official-harbor-local-dataset-");
    const jobName = "omega-local-resumable-job";
    const jobPath = path.join(outputPath, jobName);
    await mkdir(jobPath);
    const manifest = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: "harbor",
      agentImportPath: "omega_tb_agent:OmegaTerminalBenchAgent",
      model: "openai/gpt-5",
      datasetName: "terminal-bench",
      datasetVersion: "2.1",
      datasetPath,
      outputPath,
      jobName,
      taskIds: ["task-a"],
      nAttempts: 1,
      nConcurrent: 1
    });
    const configPath = path.join(jobPath, "config.json");
    const matchingConfig = {
      job_name: jobName,
      jobs_dir: outputPath,
      n_attempts: 1,
      n_concurrent_trials: 1,
      agents: [{ import_path: manifest.agentImportPath, model_name: manifest.model }],
      datasets: [{ path: datasetPath, name: null, version: null, task_names: ["task-a"] }]
    };
    await writeFile(configPath, JSON.stringify(matchingConfig), "utf8");

    await expect(validateTerminalBenchOfficialHarborJob({ manifest, jobPath })).resolves.toMatchObject({
      jobPath,
      configPath,
      jobName
    });

    await writeFile(configPath, JSON.stringify({
      ...matchingConfig,
      datasets: [{ ...matchingConfig.datasets[0], name: "unexpected-registry" }]
    }), "utf8");
    await expect(validateTerminalBenchOfficialHarborJob({ manifest, jobPath })).rejects.toThrow(
      /config\.datasets\[0\]\.name/i
    );
  });

  it("accepts Harbor's omitted default Oracle agent config", async () => {
    const outputPath = await makeRunDir("omega-official-harbor-default-agent-");
    const jobName = "omega-oracle-job";
    const jobPath = path.join(outputPath, jobName);
    await mkdir(jobPath);
    const manifest = createTerminalBenchOfficialRunManifest({
      runner: "harbor",
      harborExecutable: "harbor",
      agent: "oracle",
      dataset: "terminal-bench@2.0",
      outputPath,
      jobName
    });
    await writeFile(path.join(jobPath, "config.json"), JSON.stringify({
      job_name: jobName,
      jobs_dir: outputPath,
      datasets: [{ name: manifest.datasetName, version: manifest.datasetVersion }]
    }), "utf8");

    await expect(validateTerminalBenchOfficialHarborJob({ manifest, jobPath })).resolves.toMatchObject({
      jobPath,
      jobName
    });
  });
});

describe("official results: determinism", () => {
  it("produces an identical id, summary, and trial hashes for the same input (importedAt aside)", async () => {
    const instruction = "deterministic private instruction body";
    const payload = {
      results: [
        { task_id: "task-x", trial_name: "t1", instruction, is_resolved: true },
        { task_id: "task-y", trial_name: "t1", instruction, is_resolved: false, failure_mode: "test_failed" }
      ]
    };
    const metadata = { run_id: "determinism-run", uuid: "fixed-uuid" };

    const dirA = await makeRunDir("omega-official-results-det-a-");
    const dirB = await makeRunDir("omega-official-results-det-b-");
    await writeRun(dirA, metadata, payload);
    await writeRun(dirB, metadata, payload);

    const a = await importTerminalBenchOfficialRunEvidence({ runDir: dirA });
    const b = await importTerminalBenchOfficialRunEvidence({ runDir: dirB });

    // The evidence id is derived from runDir + metadata + summary; runDir differs by tempdir,
    // so the SUMMARY (the leaderboard-facing aggregate) must be byte-identical instead.
    expect(JSON.stringify(b.summary)).toBe(JSON.stringify(a.summary));
    // Re-importing the SAME directory preserves its content address and normalized trial evidence.
    const aRepeat = await importTerminalBenchOfficialRunEvidence({ runDir: dirA });
    expect(aRepeat.id).toBe(a.id);
    expect(aRepeat.trials[0]?.instructionSha256).toBe(a.trials[0]?.instructionSha256);
    expect(aRepeat.summary.passAtK).toEqual(a.summary.passAtK);
  });

  it("content-addresses all normalized evidence fields other than id", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      const runDir = await makeRunDir("omega-official-results-id-content-");
      const metadata = { run_id: "id-content-run" };
      const proof = bridgeVerificationTrial("First private instruction.");
      await writeRun(runDir, metadata, { results: [proof] });
      const original = await importTerminalBenchOfficialRunEvidence({ runDir });

      const changedInstruction = bridgeVerificationTrial("Changed private instruction.");
      await writeRun(runDir, metadata, { results: [changedInstruction] });
      const instructionMutation = await importTerminalBenchOfficialRunEvidence({ runDir });

      const changedProof = bridgeVerificationTrial("Changed private instruction.");
      (changedProof.bridge_verification as Record<string, unknown>).not_stub_reason = "a materially different proof rationale";
      await writeRun(runDir, metadata, { results: [changedProof] });
      const proofMutation = await importTerminalBenchOfficialRunEvidence({ runDir });

      expect(instructionMutation.id).not.toBe(original.id);
      expect(proofMutation.id).not.toBe(instructionMutation.id);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("official results: manifest + evidence artifact validators", () => {
  it("accepts a well-formed manifest and rejects one missing runner/command/integrity", () => {
    const good = {
      runner: "tb",
      command: ["tb", "run"],
      integrity: { leaderboardCompatible: true, runKind: "official" }
    };
    expect(() => parseTerminalBenchOfficialRunManifestArtifact(good)).not.toThrow();
    expect(parseTerminalBenchOfficialRunManifestArtifact(good).runner).toBe("tb");

    // wrong runner value
    expect(() =>
      parseTerminalBenchOfficialRunManifestArtifact({ runner: "other", command: [], integrity: {} })
    ).toThrow(/runner, command, or integrity/i);
    // missing command array
    expect(() =>
      parseTerminalBenchOfficialRunManifestArtifact({ runner: "harbor", integrity: {} })
    ).toThrow(/runner, command, or integrity/i);
    // missing integrity object
    expect(() =>
      parseTerminalBenchOfficialRunManifestArtifact({ runner: "harbor", command: [] })
    ).toThrow(/runner, command, or integrity/i);
    // not an object at all
    expect(() => parseTerminalBenchOfficialRunManifestArtifact([1, 2, 3])).toThrow(/Expected object/i);
  });

  it("unwraps an evidence envelope and rejects evidence missing id/summary/integrity", () => {
    const evidence = {
      id: "tb_official_evidence_abc",
      summary: { totalTrials: 1 },
      integrity: { benchmarkPrivate: true }
    };
    // bare evidence
    expect(parseTerminalBenchOfficialEvidenceArtifact(evidence).id).toBe("tb_official_evidence_abc");
    // wrapped in an { evidence } envelope
    expect(parseTerminalBenchOfficialEvidenceArtifact({ evidence }).id).toBe("tb_official_evidence_abc");

    // missing id
    expect(() =>
      parseTerminalBenchOfficialEvidenceArtifact({ summary: {}, integrity: {} })
    ).toThrow(/id, summary, and integrity/i);
    // missing summary
    expect(() =>
      parseTerminalBenchOfficialEvidenceArtifact({ id: "x", integrity: {} })
    ).toThrow(/id, summary, and integrity/i);
    // missing integrity
    expect(() =>
      parseTerminalBenchOfficialEvidenceArtifact({ id: "x", summary: {} })
    ).toThrow(/id, summary, and integrity/i);
  });
});
