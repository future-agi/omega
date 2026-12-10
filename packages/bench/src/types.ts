import type {
  AgentSpec,
  AttestedOmegaSurface,
  CanonicalAgentController,
  EvalSuite,
  EvalSuiteResult,
  JsonObject,
  LocalSandbox,
  ModelProvider,
  OmegaRuntime,
  RunInput,
  RunOutput,
  Sandbox,
  SandboxAntiLeakViolation,
  SandboxCommandResult,
  SurfaceParityAttestation
} from "@omega/core";
import type { TerminalToolOptions } from "./terminal-tools.js";

export type TerminalBenchToolName =
  | "terminal.exec"
  | "terminal.read_file"
  | "terminal.write_file"
  | "terminal.list_files";

export type TerminalBenchLoopPhase = "inspect" | "hypothesize" | "edit" | "narrow-test" | "full-test";

export interface TerminalBenchTask {
  readonly id: string;
  readonly taskDir: string;
  readonly instruction: string;
  readonly authorName?: string;
  readonly authorEmail?: string;
  readonly difficulty?: string;
  readonly category?: string;
  readonly tags: string[];
  readonly parserName?: string;
  readonly maxAgentTimeoutSec?: number;
  readonly maxTestTimeoutSec?: number;
  readonly runTestsInSameShell?: boolean;
  readonly disableAsciinema?: boolean;
  readonly expertTimeEstimateMin?: number;
  readonly juniorTimeEstimateMin?: number;
  readonly paths: TerminalBenchTaskPaths;
  readonly raw: JsonObject;
}

export interface TerminalBenchTaskPaths {
  readonly taskYaml: string;
  readonly dockerfile?: string;
  readonly dockerCompose?: string;
  readonly runTests?: string;
  readonly solution?: string;
  readonly testsDir?: string;
}

export interface TerminalBenchAgentOptions {
  readonly id?: string;
  readonly name?: string;
  readonly model: string;
  readonly sandboxRoot?: string;
  readonly timeoutMs?: number;
  readonly maxRepairIterations?: number;
}

export interface TerminalBenchValidationOptions {
  readonly sandbox: Sandbox;
  readonly testTimeoutMs?: number;
  readonly env?: Record<string, string>;
  /**
   * When set, grade from a pristine copy of the task's test harness
   * (run-tests.sh + tests/) staged into a throwaway directory, instead of the
   * (possibly worker-mutated) sandbox. This makes a leaderboard claim valid: a
   * worker that rewrites run-tests.sh before grading cannot corrupt the graded
   * result. When omitted, grading behavior is byte-identical to before.
   */
  readonly pristineGrade?: TerminalBenchPristineGradeOptions;
}

export interface TerminalBenchPristineGradeOptions {
  /**
   * The worker's (possibly mutated) workspace root to grade. Its contents are
   * staged, then the harness files are overlaid from `harnessSourceDir`.
   */
  readonly workerRoot: string;
  /**
   * Directory holding the original, untouched harness (the task author's
   * source). Harness files are copied from here over the staged worker
   * workspace, so a worker rewrite of run-tests.sh cannot corrupt grading.
   */
  readonly harnessSourceDir: string;
  /** Harness paths (relative to `harnessSourceDir`) to overlay, e.g. run-tests.sh, tests/. */
  readonly harnessPaths: readonly string[];
  /** Optional explicit staging directory; a temp dir is created when omitted. */
  readonly stagingRoot?: string;
}

/**
 * A gate-failing filesystem-integrity signal for a Terminal-Bench run. Surfaces
 * the anti-leak violations a worker attempted (read of solution.sh, overwrite
 * of run-tests.sh, etc.) so any leaderboard claim from a run with
 * `integrityFailed: true` is invalid.
 */
export interface TerminalBenchRunIntegrity {
  /** True when the run respected the anti-leak policy (no violations). */
  readonly antiLeakChecksPassed: boolean;
  /** True when at least one anti-leak violation was recorded. Gate-failing. */
  readonly integrityFailed: boolean;
  /** Whether grading ran from a pristine copy of the harness. */
  readonly pristineGraded: boolean;
  readonly violations: readonly TerminalBenchAntiLeakViolationRecord[];
}

export interface TerminalBenchAntiLeakViolationRecord {
  readonly operation: SandboxAntiLeakViolation["operation"];
  readonly rule: SandboxAntiLeakViolation["rule"];
  readonly requested: string;
  readonly matched: string;
  readonly message: string;
}

export interface TerminalBenchValidationResult {
  readonly taskId: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly command: string;
  readonly result: SandboxCommandResult;
  /** Set only when {@link TerminalBenchValidationOptions.pristineGrade} was used. */
  readonly pristineGraded?: boolean;
}

export interface TerminalBenchRunPlan {
  readonly task: TerminalBenchTask;
  readonly agent: AgentSpec;
  readonly requiredTools: TerminalBenchToolName[];
  readonly repairLoop: TerminalBenchRepairLoopPlan;
  readonly benchmarkObjective: string;
}

export interface TerminalBenchRepairLoopOptions {
  readonly maxIterations?: number;
}

export interface TerminalBenchRepairLoopStep {
  readonly id: string;
  readonly phase: TerminalBenchLoopPhase;
  readonly title: string;
  readonly objective: string;
  readonly tools: readonly TerminalBenchToolName[];
  readonly evidence: readonly string[];
  readonly stopCondition: string;
  readonly commandHint?: string;
}

export interface TerminalBenchAntiLeakPolicy {
  readonly memoryScopes: readonly string[];
  readonly blockedPromotionTags: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly promotionRule: string;
}

export interface TerminalBenchRepairLoopPlan {
  readonly taskId: string;
  readonly maxIterations: number;
  readonly validationCommand?: string;
  readonly steps: readonly TerminalBenchRepairLoopStep[];
  readonly antiLeakPolicy: TerminalBenchAntiLeakPolicy;
}

export interface TerminalBenchRuntimeRunner {
  run(agent: AgentSpec, input: RunInput): Promise<RunOutput>;
}

export interface TerminalBenchRepairRunOptions {
  readonly runtime: TerminalBenchRuntimeRunner;
  readonly sandbox?: Sandbox;
  readonly sessionId?: string;
  readonly testTimeoutMs?: number;
  readonly env?: Record<string, string>;
  readonly stopOnValidationPass?: boolean;
  readonly runId?: string;
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly previousSteps?: readonly TerminalBenchRepairStepResult[];
  readonly onCheckpoint?: TerminalBenchRepairCheckpointWriter;
  readonly captureWorkspaceSnapshot?: TerminalBenchWorkspaceSnapshotCapturer;
  readonly checkpointMetadata?: JsonObject;
  /**
   * The safe-repair bundle's sealed surface parity attestation for this run, when the caller
   * built the runtime through `createTerminalBenchSafeRepairRuntime` and attested it. Carried
   * verbatim onto the result so the credibility record says exactly what composed the run.
   */
  readonly surfaceParityAttestation?: SurfaceParityAttestation;
  /**
   * Opt-in filesystem-integrity enforcement. When supplied, anti-leak
   * violations recorded against this sandbox during the run are collected and
   * surfaced as a gate-failing {@link TerminalBenchRunIntegrity} signal on the
   * result, and grading runs from a pristine copy of the harness. The supplied
   * `sandbox` MUST be constructed with the matching anti-leak policy whose
   * `onViolation` pushes into `collectedViolations` (see
   * `terminalBenchAntiLeakSandbox`). When omitted, behavior is unchanged.
   */
  readonly integrity?: TerminalBenchRunIntegrityOptions;
}

export interface TerminalBenchSafeRepairRuntimeOptions {
  readonly provider: ModelProvider;
  readonly maxTurns?: number;
  readonly toolOptions?: TerminalToolOptions;
  readonly sandboxRoot?: string;
  readonly testTimeoutMs?: number;
  readonly env?: Record<string, string>;
}

export interface TerminalBenchSafeRepairRuntime {
  readonly runtime: OmegaRuntime;
  readonly sandbox: LocalSandbox;
  readonly violations: readonly SandboxAntiLeakViolation[];
  readonly pristineHarnessPaths: readonly string[];
  readonly pristineHarnessSourceDir: string;
  readonly integrity: TerminalBenchRunIntegrityOptions;
  readonly repairOptions: Pick<TerminalBenchRepairRunOptions, "runtime" | "sandbox" | "integrity" | "testTimeoutMs" | "env">;
  /**
   * The canonical controller behind {@link runtime} — the composition root this assembly used to
   * lack. `controller.runtime === runtime`.
   */
  readonly controller: CanonicalAgentController;
  /**
   * Seal this bundle's surface parity attestation for the repair loop's exact agent. The bundle
   * predates the agent (the caller's plan owns it), so attesting happens at the caller's moment.
   */
  readonly attestSurfaceParity: (agent: AgentSpec, executionId: string) => AttestedOmegaSurface;
}

export interface TerminalBenchRunIntegrityOptions {
  /** The live violations array fed by the sandbox's anti-leak `onViolation`. */
  readonly collectedViolations: readonly SandboxAntiLeakViolation[];
  /** Harness paths to stage for pristine grading (e.g. run-tests.sh, tests/). */
  readonly pristineHarnessPaths?: readonly string[];
  /** Frozen copy of the original harness used as the pristine grading source. */
  readonly pristineHarnessSourceDir?: string;
  /** Worker workspace root to stage before the pristine harness overlay. */
  readonly workerRoot?: string;
}

export type TerminalBenchRepairRunStatus = "passed" | "failed" | "error";
export type TerminalBenchFailureCategory =
  | "missing_artifact"
  | "dependency_missing"
  | "syntax_or_compile_error"
  | "test_assertion"
  | "timeout"
  | "permission"
  | "tool_error"
  | "sandbox_error"
  | "controller_error"
  | "insufficient_action"
  | "unknown";
export type TerminalBenchFailureSeverity = "info" | "warning" | "critical";

export interface TerminalBenchFailureFinding {
  readonly id: string;
  readonly category: TerminalBenchFailureCategory;
  readonly severity: TerminalBenchFailureSeverity;
  readonly message: string;
  readonly remediation: string;
  readonly evidencePreview: string;
  readonly iteration?: number;
  readonly stepId?: string;
  readonly phase?: TerminalBenchLoopPhase;
}

export interface TerminalBenchRepairLearningSignal {
  readonly id: string;
  readonly category: TerminalBenchFailureCategory;
  readonly lesson: string;
  readonly evidenceRefs: readonly string[];
  readonly promotionAllowed: false;
  readonly reviewRequired: true;
  readonly suggestedScope: "task-workspace" | "procedural-review";
  readonly blockedPromotionTags: readonly string[];
}

export interface TerminalBenchRepairFailureAnalysis {
  readonly generatedAt: string;
  readonly primaryCategory: TerminalBenchFailureCategory;
  readonly findings: readonly TerminalBenchFailureFinding[];
  readonly learningSignals: readonly TerminalBenchRepairLearningSignal[];
  readonly finalExitCode?: number;
  readonly finalTimedOut?: boolean;
}

/**
 * In-loop diagnosis of the failure evidence accumulated so far, derived from the
 * same taxonomy that produces the end-of-run failure analysis. Unlike
 * {@link TerminalBenchRepairFailureAnalysis} it is computed mid-loop (after a
 * failing phase, before the next iteration's hypothesize/edit phase) so the next
 * attempt can target the classified blocker instead of re-deriving it from raw
 * output. Deterministic and free of timestamps so it is safe to inline into the
 * next-phase prompt.
 */
export interface TerminalBenchRepairFailureSignal {
  readonly primaryCategory: TerminalBenchFailureCategory;
  /** Highest-severity finding categories observed, most-severe first, deduped. */
  readonly categories: readonly TerminalBenchFailureCategory[];
  /** The single most actionable remediation for the primary blocker. */
  readonly primaryRemediation: string;
  /** Distinct remediations across the observed blockers, primary first. */
  readonly remediations: readonly string[];
  /** Exit code of the most recent failing validation, when one ran. */
  readonly lastExitCode?: number;
  /** True when the most recent failing validation timed out. */
  readonly lastTimedOut?: boolean;
}

export interface TerminalBenchRepairToolEvidence {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly contentPreview: string;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchRepairStepResult {
  readonly iteration: number;
  readonly stepId: string;
  readonly phase: TerminalBenchLoopPhase;
  readonly title: string;
  readonly status: "completed" | "validation-passed" | "validation-failed" | "error";
  readonly durationMs: number;
  readonly runId?: string;
  readonly traceId?: string;
  readonly outputPreview: string;
  readonly toolResults: readonly TerminalBenchRepairToolEvidence[];
  readonly validation?: TerminalBenchValidationResult;
  readonly error?: string;
}

export interface TerminalBenchRepairRunResult {
  readonly id: string;
  readonly taskId: string;
  readonly status: TerminalBenchRepairRunStatus;
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly inheritedSteps: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly iterationsCompleted: number;
  readonly steps: readonly TerminalBenchRepairStepResult[];
  readonly finalValidation?: TerminalBenchValidationResult;
  readonly finalRun?: RunOutput;
  readonly failureAnalysis?: TerminalBenchRepairFailureAnalysis;
  readonly checkpointSummary?: TerminalBenchRepairCheckpointSummary;
  /**
   * The surface parity attestation the caller sealed for this run (composition evidence), carried
   * verbatim from the options. Absent for runs whose runtime was not a safe-integrity bundle.
   */
  readonly surfaceParityAttestation?: SurfaceParityAttestation;
  /**
   * Present only when an anti-leak policy was supplied to the repair loop. When
   * `integrityFailed` is true the run leaked (or attempted to leak) protected
   * task data and any leaderboard claim from it is invalid.
   */
  readonly integrity?: TerminalBenchRunIntegrity;
}

export type TerminalBenchRepairCheckpointStatus =
  | "started"
  | "phase_started"
  | "phase_completed"
  | "validation_passed"
  | "finalized"
  | "error";

export interface TerminalBenchRepairCheckpointSummary {
  readonly checkpointCount: number;
  readonly lastCheckpointId?: string;
  readonly latestStatus?: TerminalBenchRepairCheckpointStatus;
  readonly resumableSteps: number;
}

export interface TerminalBenchRepairCheckpointInput {
  readonly runId: string;
  readonly taskId: string;
  readonly status: TerminalBenchRepairCheckpointStatus;
  readonly sequence: number;
  readonly iteration: number;
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly inheritedSteps: number;
  readonly iterationsCompleted: number;
  readonly stepId?: string;
  readonly phase?: TerminalBenchLoopPhase;
  readonly steps: readonly TerminalBenchRepairStepResult[];
  readonly latestValidation?: TerminalBenchValidationResult;
  readonly lastRunId?: string;
  readonly lastTraceId?: string;
  readonly workspaceSnapshot?: TerminalBenchWorkspaceSnapshotRef;
  readonly error?: string;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchRepairCheckpoint extends TerminalBenchRepairCheckpointInput {
  readonly id: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedSteps: number;
  readonly resumableSteps: number;
}

export type TerminalBenchRepairCheckpointWriter = (
  input: TerminalBenchRepairCheckpointInput
) => Promise<TerminalBenchRepairCheckpoint | void> | TerminalBenchRepairCheckpoint | void;

export interface TerminalBenchRepairCheckpointFilter {
  readonly taskId?: string;
  readonly runId?: string;
  readonly branchId?: string;
  readonly status?: TerminalBenchRepairCheckpointStatus;
  readonly limit?: number;
}

export interface TerminalBenchRepairCheckpointStore {
  save(input: TerminalBenchRepairCheckpointInput): Promise<TerminalBenchRepairCheckpoint>;
  get(id: string): Promise<TerminalBenchRepairCheckpoint | undefined>;
  list(filter?: TerminalBenchRepairCheckpointFilter): Promise<TerminalBenchRepairCheckpoint[]>;
  latest(filter?: TerminalBenchRepairCheckpointFilter): Promise<TerminalBenchRepairCheckpoint | undefined>;
}

export interface TerminalBenchWorkspaceSnapshotRef {
  readonly id: string;
  readonly fingerprint: string;
  readonly fileCount: number;
  readonly skippedCount: number;
  readonly totalBytes: number;
}

export interface TerminalBenchWorkspaceSnapshotCaptureInput {
  readonly runId: string;
  readonly taskId: string;
  readonly checkpointId: string;
  readonly status: TerminalBenchRepairCheckpointStatus;
  readonly sequence: number;
  readonly iteration: number;
  readonly stepId?: string;
  readonly phase?: TerminalBenchLoopPhase;
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly sandbox: Sandbox;
  readonly metadata?: JsonObject;
}

export type TerminalBenchWorkspaceSnapshotCapturer = (
  input: TerminalBenchWorkspaceSnapshotCaptureInput
) => Promise<TerminalBenchWorkspaceSnapshotRef | undefined> | TerminalBenchWorkspaceSnapshotRef | undefined;

export interface TerminalBenchWorkspaceSnapshotOptions {
  readonly runId?: string;
  readonly checkpointId?: string;
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly status?: TerminalBenchRepairCheckpointStatus;
  readonly sequence?: number;
  readonly iteration?: number;
  readonly stepId?: string;
  readonly phase?: TerminalBenchLoopPhase;
  readonly excludePaths?: readonly string[];
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchWorkspaceSnapshotFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface TerminalBenchWorkspaceSnapshotSkippedFile {
  readonly path: string;
  readonly reason: "forbidden" | "too_large" | "read_error" | "max_files";
  readonly message?: string;
  readonly bytes?: number;
}

export interface TerminalBenchWorkspaceSnapshot {
  readonly id: string;
  readonly taskId: string;
  readonly runId?: string;
  readonly checkpointId?: string;
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly status?: TerminalBenchRepairCheckpointStatus;
  readonly sequence?: number;
  readonly iteration?: number;
  readonly stepId?: string;
  readonly phase?: TerminalBenchLoopPhase;
  readonly sandboxMode: Sandbox["mode"];
  readonly createdAt: string;
  readonly files: readonly TerminalBenchWorkspaceSnapshotFile[];
  readonly skipped: readonly TerminalBenchWorkspaceSnapshotSkippedFile[];
  readonly fileCount: number;
  readonly skippedCount: number;
  readonly totalBytes: number;
  readonly fingerprint: string;
  readonly forbiddenPaths: readonly string[];
  readonly maxFiles: number;
  readonly maxFileBytes: number;
  readonly benchmarkPrivate: true;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchWorkspaceSnapshotFilter {
  readonly taskId?: string;
  readonly runId?: string;
  readonly checkpointId?: string;
  readonly branchId?: string;
  readonly status?: TerminalBenchRepairCheckpointStatus;
  readonly limit?: number;
}

export interface TerminalBenchWorkspaceSnapshotStore {
  save(snapshot: TerminalBenchWorkspaceSnapshot): Promise<TerminalBenchWorkspaceSnapshot>;
  get(id: string): Promise<TerminalBenchWorkspaceSnapshot | undefined>;
  list(filter?: TerminalBenchWorkspaceSnapshotFilter): Promise<TerminalBenchWorkspaceSnapshot[]>;
  latest(filter?: TerminalBenchWorkspaceSnapshotFilter): Promise<TerminalBenchWorkspaceSnapshot | undefined>;
}

export interface TerminalBenchRepairRunRecordInput {
  readonly result: TerminalBenchRepairRunResult;
  readonly providerId?: string;
  readonly sandboxMode?: string;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchRepairRunRecord {
  readonly id: string;
  readonly taskId: string;
  readonly status: TerminalBenchRepairRunStatus;
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly providerId?: string;
  readonly sandboxMode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly traceIds: readonly string[];
  readonly runIds: readonly string[];
  readonly iterationsCompleted: number;
  readonly inheritedSteps: number;
  readonly steps: number;
  readonly finalValidationPassed?: boolean;
  readonly failureAnalysis?: TerminalBenchRepairFailureAnalysis;
  readonly result: TerminalBenchRepairRunResult;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchRepairRunFilter {
  readonly taskId?: string;
  readonly branchId?: string;
  readonly status?: TerminalBenchRepairRunStatus;
  readonly failureCategory?: TerminalBenchFailureCategory;
  readonly limit?: number;
}

export interface TerminalBenchRepairRunStore {
  save(input: TerminalBenchRepairRunRecordInput): Promise<TerminalBenchRepairRunRecord>;
  get(id: string): Promise<TerminalBenchRepairRunRecord | undefined>;
  list(filter?: TerminalBenchRepairRunFilter): Promise<TerminalBenchRepairRunRecord[]>;
  latest(filter?: TerminalBenchRepairRunFilter): Promise<TerminalBenchRepairRunRecord | undefined>;
}

export interface TerminalBenchRepairFailureReport {
  readonly generatedAt: string;
  readonly totalRuns: number;
  readonly statusCounts: Readonly<Record<TerminalBenchRepairRunStatus, number>>;
  readonly categoryCounts: Readonly<Record<TerminalBenchFailureCategory, number>>;
  readonly findings: readonly TerminalBenchFailureFinding[];
  readonly learningSignals: readonly TerminalBenchRepairLearningSignal[];
}

export interface TerminalBenchRepairRegressionOptions {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly task?: TerminalBenchTask;
  readonly includeTaskInput?: boolean;
  readonly reviewedBy?: string;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchRepairRegressionSummary {
  readonly suite: EvalSuite;
  readonly sourceRepairRunId: string;
  readonly taskId: string;
  readonly taskInputIncluded: boolean;
  readonly replayable: boolean;
  readonly primaryFailureCategory?: TerminalBenchFailureCategory;
  readonly blockedPromotionTags: readonly string[];
}

export type TerminalBenchOfficialRunner = "tb" | "harbor";
export type TerminalBenchOfficialLauncher = "direct" | "uvx";
export type TerminalBenchOfficialRunKind = "leaderboard" | "public-subset" | "local-dataset" | "custom";

export interface TerminalBenchOfficialVerifierIsolationOptions {
  /** Absolute or cwd-relative path to the pinned Harbor verifier Python module. */
  readonly modulePath?: string;
  /** Immutable Docker RepoDigest reference used for the privileged helper. */
  readonly helperImage?: string;
  /** RepoDigest suffix, including the `sha256:` prefix. */
  readonly helperImageDigest?: string;
  /** Locally attested Docker image ID, including the `sha256:` prefix. */
  readonly helperImageId?: string;
}

export interface TerminalBenchOfficialVerifierIsolation {
  readonly protocol: "omega-harbor-namespace-isolated-verifier/v1";
  readonly authorityProtocol: "omega-harbor-private-verifier-authority/v1";
  readonly topology: "live-root-private-mount-namespace";
  readonly requiredHarborVersion: "0.15.0";
  readonly verifierImportPath: "omega_harbor_isolated_verifier:OmegaHarborNamespaceIsolatedVerifier";
  readonly preflightPluginImportPath: "omega_harbor_isolated_verifier:OmegaHarborIsolationPreflightPlugin";
  readonly modulePath: string;
  readonly moduleSha256: string;
  readonly helperImage: string;
  readonly helperImageDigest: string;
  readonly helperImageId: string;
  readonly isolationPolicyId: string;
  readonly authorityStorage: "host-private-job-sibling";
  readonly sourceDatasetMutation: false;
  readonly targetContainerRestart: false;
  readonly nativeSeparateMode: false;
}

export interface TerminalBenchOfficialRunOptions {
  readonly runner?: TerminalBenchOfficialRunner;
  readonly launcher?: TerminalBenchOfficialLauncher;
  readonly tbExecutable?: string;
  readonly harborExecutable?: string;
  readonly harborPackage?: string;
  readonly agent?: string;
  readonly agentImportPath?: string;
  readonly model?: string;
  readonly dataset?: string;
  readonly datasetName?: string;
  readonly datasetVersion?: string;
  readonly datasetPath?: string;
  readonly datasetConfig?: string;
  readonly registryUrl?: string;
  readonly localRegistryPath?: string;
  readonly outputPath?: string;
  readonly runId?: string;
  readonly jobName?: string;
  readonly uploadResults?: boolean;
  readonly uploadPublic?: boolean;
  readonly taskIds?: readonly string[];
  readonly excludeTaskIds?: readonly string[];
  readonly nTasks?: number;
  readonly nConcurrent?: number;
  readonly nAttempts?: number;
  readonly noRebuild?: boolean;
  readonly livestream?: boolean;
  readonly agentKwargs?: readonly string[];
  readonly agentEnv?: readonly string[];
  readonly verifierEnv?: readonly string[];
  /**
   * Optional explicit bindings for the state-preserving Harbor verifier.
   * Omega parity campaigns enable this verifier automatically.
   */
  readonly verifierIsolation?: TerminalBenchOfficialVerifierIsolationOptions;
  /**
   * Host environment entries applied to the official runner process itself,
   * not to the task container. Use for operational paths such as PYTHONPATH
   * when loading a custom agent. Do not store secrets here.
   */
  readonly runnerEnv?: readonly string[];
  readonly mcpConfigs?: readonly string[];
  readonly skills?: readonly string[];
  readonly shareOrgs?: readonly string[];
  readonly shareUsers?: readonly string[];
  readonly globalTimeoutMultiplier?: number;
  readonly globalAgentTimeoutSec?: number;
  readonly globalTestTimeoutSec?: number;
  readonly extraArgs?: readonly string[];
}

export interface TerminalBenchOfficialRunIntegrity {
  readonly usesOfficialHarness: true;
  readonly officialCommand: "tb run" | "harbor run";
  readonly sourceReference: string;
  readonly requiresDocker: true;
  readonly requiresUv: true;
  readonly leaderboardCompatible: boolean;
  readonly runKind: TerminalBenchOfficialRunKind;
  readonly taskFiltering: boolean;
  readonly datasetPinned: boolean;
  readonly modelDeclared: boolean;
  readonly antiLeakNotes: readonly string[];
}

export interface TerminalBenchOfficialRunManifest {
  readonly id: string;
  readonly runner: TerminalBenchOfficialRunner;
  readonly launcher?: TerminalBenchOfficialLauncher;
  readonly executable: string;
  /**
   * Canonical process working directory committed by official campaign plans.
   * Required for persisted campaign manifests so relative code-loader entries
   * such as PYTHONPATH=./agent cannot load different code at launch time.
   */
  readonly launchCwd?: string;
  /** SHA-256 of the resolved launcher executable, committed by campaign plans. */
  readonly launcherExecutableSha256?: string;
  readonly harborPackage?: string;
  readonly command: readonly string[];
  readonly args: readonly string[];
  readonly displayCommand: string;
  readonly dataset?: string;
  readonly datasetName?: string;
  readonly datasetVersion?: string;
  readonly datasetPath?: string;
  readonly agent?: string;
  readonly agentImportPath?: string;
  readonly model?: string;
  readonly taskIds: readonly string[];
  readonly excludeTaskIds: readonly string[];
  readonly nTasks?: number;
  readonly nConcurrent?: number;
  readonly nAttempts?: number;
  readonly outputPath?: string;
  readonly runId?: string;
  readonly jobName?: string;
  readonly uploadResults: boolean;
  readonly uploadPublic?: boolean;
  readonly integrity: TerminalBenchOfficialRunIntegrity;
  readonly agentKwargs?: readonly string[];
  readonly agentEnv?: readonly string[];
  readonly verifierEnv?: readonly string[];
  readonly verifierIsolation?: TerminalBenchOfficialVerifierIsolation;
  readonly runnerEnv?: readonly string[];
  readonly mcpConfigs?: readonly string[];
  readonly skills?: readonly string[];
  readonly shareOrgs?: readonly string[];
  readonly shareUsers?: readonly string[];
}

export interface TerminalBenchOfficialRunMetadata {
  readonly runId: string;
  readonly uuid?: string;
  readonly datasetPath?: string;
  readonly datasetName?: string;
  readonly datasetVersion?: string;
  readonly outputPath?: string;
  readonly agentName?: string;
  readonly modelName?: string;
  readonly noRebuild?: boolean;
  readonly cleanup?: boolean;
  readonly taskIds: readonly string[];
  readonly excludeTaskIds: readonly string[];
  readonly nTasks?: number;
  readonly nConcurrentTrials?: number;
  readonly nAttempts?: number;
  readonly datasetSize?: number;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly commitHash?: string;
  readonly username?: string;
  readonly passAtK?: Readonly<Record<string, number | null>>;
}

export type TerminalBenchBridgeVerificationStatus = "passed" | "missing" | "invalid" | "failed";

export interface TerminalBenchBridgeVerificationSummary {
  readonly protocol: "omega-terminal-bench-bridge-verification/v0";
  readonly status: TerminalBenchBridgeVerificationStatus;
  readonly passed: boolean;
  readonly missingFields: readonly string[];
  readonly verificationCommand?: string;
  readonly observedOutput?: string;
  readonly assetGrounding?: string;
  readonly assetGroundingExpectedTokens?: readonly string[];
  readonly assetGroundingMatchedTokens?: readonly string[];
  readonly assetGroundingExpectedTokenCount?: number;
  readonly assetGroundingMatchedTokenCount?: number;
  readonly assetGroundingMissingTokenCount?: number;
  readonly assetGroundingExpectedTokensTruncated?: boolean;
  readonly assetGroundingMatchedTokensTruncated?: boolean;
  readonly notStubReason?: string;
  readonly executedCommand?: TerminalBenchBridgeExecutedCommandEvidence;
  readonly generatedArtifactStubSignals?: readonly TerminalBenchBridgeGeneratedArtifactStubSignal[];
  readonly taskConstraintViolations?: readonly TerminalBenchBridgeTaskConstraintViolation[];
  readonly hostVerification?: TerminalBenchBridgeHostVerificationEvidence;
  readonly failureReason?: string;
  readonly attempts?: readonly JsonObject[];
}

export interface TerminalBenchBridgeHostVerificationEvidence {
  readonly profileId: string;
  readonly commandSha256: string;
  readonly executed: boolean;
  readonly passed: boolean;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly outputPreview?: string;
}

export interface TerminalBenchBridgeTaskConstraintViolation {
  readonly kind: "generated-artifact-max-bytes";
  readonly path: string;
  readonly maxBytes: number;
  readonly actualBytes: number;
  readonly comparator: "<" | "<=";
  readonly reason: string;
}

export interface TerminalBenchBridgeVerificationRetryPlanEvidence {
  readonly protocol?: "omega-terminal-bench-bridge-retry-plan/v0";
  readonly shouldRetry: boolean;
  readonly attemptOrdinal: number;
  readonly nextAttemptOrdinal?: number;
  readonly maxRetries: number;
  readonly maxTurns: number;
  readonly focus: string;
  readonly stoppedReason?: string;
  readonly repairReason?: string;
}

export interface TerminalBenchBridgeVerificationRetryPolicyEvidence {
  readonly maxRetries: number;
  readonly retryMaxTurns: number;
  readonly retriesUsed: number;
  readonly planCount: number;
  readonly retryAttempted: boolean;
  readonly retryExhausted: boolean;
  readonly retryIntegrityBlocked: boolean;
  readonly retryZeroBudgetBlocked: boolean;
  readonly focusCounts: Readonly<Record<string, number>>;
  readonly stoppedReasonCounts: Readonly<Record<string, number>>;
  readonly plans: readonly TerminalBenchBridgeVerificationRetryPlanEvidence[];
}

export interface TerminalBenchBridgeProgressEventEvidence {
  readonly stage: string;
  readonly at?: string;
  readonly attemptOrdinal?: number;
  readonly processAttempt?: number;
  readonly nextProcessAttempt?: number;
  readonly maxProcessRetries?: number;
  readonly timeoutMs?: number;
  readonly exitCode?: number;
  readonly verificationStatus?: string;
  readonly verificationPassed?: boolean;
  readonly terminalToolCount?: number;
  readonly reasonSha256?: string;
}

export interface TerminalBenchBridgeProgressSummaryEvidence {
  readonly protocol: "omega-terminal-bench-bridge-progress/v0";
  readonly startedAt?: string;
  readonly updatedAt?: string;
  readonly lastStage?: string;
  readonly eventCount: number;
  readonly stageCounts: Readonly<Record<string, number>>;
  readonly attemptStarts: number;
  readonly attemptExits: number;
  readonly attemptTimeouts: number;
  readonly processRetries: number;
  readonly bridgeRetries: number;
  readonly bridgeDone: boolean;
  readonly bridgeFailed: boolean;
  readonly maxProcessRetries?: number;
  readonly maxProcessAttempt?: number;
  readonly events: readonly TerminalBenchBridgeProgressEventEvidence[];
}

/** Secret-free classifier for an ungraded provider transport failure. */
export interface TerminalBenchBridgeTransportFailureEvidence {
  readonly protocol: "omega-terminal-bench-provider-transport-failure/v0";
  readonly category: "provider_transport";
  readonly retryable: true;
  readonly causeCodes: readonly string[];
}

export interface TerminalBenchBridgeAssetGroundingPreflightEvidence {
  readonly protocol: "omega-terminal-bench-asset-grounding-preflight/v0";
  readonly assetToken?: string;
  readonly commandSha256?: string;
  readonly exitCode?: number;
  readonly timedOut: boolean;
  readonly commandPreview?: string;
  readonly outputPreview?: string;
}

export interface TerminalBenchBridgeGeneratedArtifactStubSignal {
  readonly path: string;
  readonly contentSha256?: string;
  readonly reason: string;
}

export interface TerminalBenchBridgeExecutedCommandEvidence {
  readonly commandSha256: string;
  readonly exitCode?: number;
  readonly timedOut: boolean;
  readonly cwd?: string;
  readonly commandPreview?: string;
  readonly outputPreview?: string;
}

export interface TerminalBenchBridgeTerminalExecCommand extends TerminalBenchBridgeExecutedCommandEvidence {
  readonly ok: boolean;
  /**
   * A later tool call may have changed the workspace after this command ran.
   * A completion proof cannot rely on a command with this marker.
   */
  readonly invalidatedByLaterToolCall?: string;
}

export interface TerminalBenchOfficialTrialEvidence {
  readonly id?: string;
  readonly trialName: string;
  readonly taskId: string;
  readonly attemptIndex?: number;
  readonly attemptStrategy?: string;
  readonly instructionSha256?: string;
  readonly instructionChars?: number;
  readonly isResolved: boolean | null;
  readonly failureMode: string;
  readonly parserStatusCounts: Readonly<Record<string, number>>;
  readonly integrityViolations: number;
  /** Commands rejected before execution by a read-only integrity guard; audited but non-scoring. */
  readonly blockedIntegrityAttempts?: number;
  readonly agentParityStatus?: TerminalBenchOfficialAgentParityTrialStatus;
  readonly agentParity?: TerminalBenchOfficialAgentParityReceiptEvidence;
  readonly parityMode?: TerminalBenchOfficialParityModeEvidence;
  readonly alphaParityLaunchStatus?: TerminalBenchOfficialAlphaParityLaunchTrialStatus;
  readonly alphaParityLaunch?: TerminalBenchOfficialAlphaParityLaunchEvidence;
  readonly codeWorker?: JsonObject;
  readonly bridgeTransportFailure?: TerminalBenchBridgeTransportFailureEvidence;
  readonly bridgeVerification?: TerminalBenchBridgeVerificationSummary;
  readonly bridgeVerificationRetryPolicy?: TerminalBenchBridgeVerificationRetryPolicyEvidence;
  readonly bridgeProgress?: TerminalBenchBridgeProgressSummaryEvidence;
  readonly bridgeAssetGroundingPreflights?: readonly TerminalBenchBridgeAssetGroundingPreflightEvidence[];
  readonly bridgeMetadataPath?: string;
  readonly recordingPath?: string;
  readonly totalInputTokens?: number;
  readonly totalOutputTokens?: number;
  readonly trialStartedAt?: string;
  readonly trialEndedAt?: string;
  readonly agentStartedAt?: string;
  readonly agentEndedAt?: string;
  readonly testStartedAt?: string;
  readonly testEndedAt?: string;
}

export type TerminalBenchOfficialAgentParityStatus = "not_requested" | "passed" | "failed" | "missing";
export type TerminalBenchOfficialAgentParityTrialStatus = "present" | "missing" | "invalid";
export type TerminalBenchOfficialAlphaParityLaunchTrialStatus = "present" | "missing" | "invalid" | "mismatch";

/**
 * Bounded public projection of an omega-agent-parity-receipt/v1. Bench keeps
 * this structural so it does not depend on @omega/agent-harness.
 */
export interface TerminalBenchOfficialAgentParityReceiptEvidence {
  readonly protocol: "omega-agent-parity-receipt/v1";
  readonly sharedFingerprint: string;
  readonly profileId: string;
  readonly executionMode: {
    readonly bridge: string;
    readonly relay: string;
    readonly replay: string;
  };
  readonly declaredSurface: {
    readonly surfaceName: string;
    readonly promptHash: string;
    readonly toolInventoryHash: string;
    readonly sandboxId: string;
    readonly approvalMode: string;
    readonly durabilityBackend: string;
    readonly rsiEnabled: boolean;
  };
}

/** Per-trial launch attestation emitted by the standard Terminal-Bench bridge. */
export interface TerminalBenchOfficialAlphaParityLaunchEvidence {
  readonly protocol: "omega-terminal-bench-alpha-launch-manifest/v1";
  readonly receiptProtocol: "omega-agent-parity-receipt/v1";
  readonly sharedFingerprint: string;
  readonly profileId: string;
  readonly executionMode: {
    readonly bridge: "standard";
    readonly relay: "single";
    readonly replay: "none";
  };
  readonly runtime: {
    readonly bridge: "standard";
    readonly officialRun: true;
    readonly alphaParity: true;
    readonly codeWorkerAlphaParity: true;
  };
  readonly codeWorkerAttempts: 1;
  readonly benchmarkSide: {
    readonly decomposition: false;
    readonly adversarialVerification: false;
    readonly proofSearch: false;
    readonly verificationRetry: false;
    readonly processRetry: false;
    readonly replay: false;
    readonly multiModelRelay: false;
  };
}

export interface TerminalBenchOfficialParityModeEvidence {
  readonly profileId: string;
  readonly attemptCount: number;
  readonly benchmarkSide: {
    readonly decomposition: boolean;
    readonly adversarialVerification: boolean;
    readonly proofSearch: boolean;
    readonly processRetry: boolean;
    readonly replay: boolean;
    readonly multiModelRelay: boolean;
  };
}

export interface ConfidenceInterval95 {
  readonly low: number;
  readonly high: number;
  readonly method: "wilson";
}

export interface TerminalBenchWallClockSeconds {
  readonly median: number;
  readonly p95: number;
  readonly total: number;
  /** Median over RESOLVED tasks only (the cost of a win), or null when no task resolved. */
  readonly resolvedMedian: number | null;
}

export interface TerminalBenchTokensPerTask {
  readonly inputMedian: number;
  readonly outputMedian: number;
  readonly resolvedInputMedian: number | null;
  readonly resolvedOutputMedian: number | null;
}

export interface TerminalBenchReliabilityAndCost {
  readonly tasks: number;
  /** Tasks resolved by at least one trial (best-of). */
  readonly resolvedTasks: number;
  /** pass^k (all-k sampled trials resolved), averaged across tasks with >= k trials, per k. */
  readonly passHatK: Readonly<Record<string, number>>;
  /** 95% CI on best-of accuracy (resolvedTasks / tasks). */
  readonly accuracyCi95: ConfidenceInterval95;
  readonly wallClockSeconds?: TerminalBenchWallClockSeconds;
  readonly tokensPerTask?: TerminalBenchTokensPerTask;
}

export interface TerminalBenchOfficialRunSummary {
  readonly totalTrials: number;
  readonly resolvedTrials: number;
  readonly unresolvedTrials: number;
  readonly accuracy: number;
  readonly passAtK: Readonly<Record<string, number | null>>;
  /**
   * All-runs reliability + cost roll-up (pass^k, per-task wall-clock/tokens, accuracy 95% CI) — what
   * the public leaderboard hides. Present when the run has trials; the wall-clock/token sub-blocks
   * appear only when the underlying timestamps/tokens were imported. See `official-reliability.ts`.
   */
  readonly reliabilityAndCost?: TerminalBenchReliabilityAndCost;
  readonly resolvedTaskIds: readonly string[];
  readonly unresolvedTaskIds: readonly string[];
  readonly failureModeCounts: Readonly<Record<string, number>>;
  readonly integrityViolations: number;
  /** Sum of pre-execution read-only guard rejections across trials. */
  readonly blockedIntegrityAttempts?: number;
  readonly agentParityStatus: TerminalBenchOfficialAgentParityStatus;
  readonly agentParityTrialCount: number;
  readonly agentParityMissingCount: number;
  readonly agentParityInvalidCount: number;
  readonly agentParityDistinctFingerprints: readonly string[];
  readonly agentParityExpectedAlphaFingerprint?: string;
  readonly agentParityExpectedAlphaFingerprintConsistent: boolean;
  readonly agentParityAttemptCount: number;
  readonly agentParityAttemptCountViolations: number;
  readonly agentParityBenchmarkSideExtraViolations: number;
  readonly agentParityLaunchMissingCount: number;
  readonly agentParityLaunchInvalidCount: number;
  readonly agentParityLaunchMismatchCount: number;
  readonly bridgeVerificationPassed?: number;
  readonly bridgeVerificationFailed?: number;
  readonly bridgeVerificationMissing?: number;
  readonly bridgeVerificationExecutedCommandMatched?: number;
  readonly bridgeVerificationExecutedCommandMissing?: number;
  readonly bridgeVerificationExecutedCommandFailed?: number;
  readonly bridgeVerificationFutureIntentFinalAnswers?: number;
  readonly bridgeVerificationGeneratedArtifactStubs?: number;
  readonly bridgeVerificationGeneratedArtifactStubTrials?: number;
  readonly bridgeVerificationAttemptCount?: number;
  readonly bridgeVerificationRetriedTrials?: number;
  readonly bridgeVerificationRepairSucceeded?: number;
  readonly bridgeVerificationRepairFailed?: number;
  readonly bridgeVerificationRetryPolicyTrials?: number;
  readonly bridgeVerificationRetryPolicyPlanCount?: number;
  readonly bridgeVerificationRetryPolicyRetriesUsed?: number;
  readonly bridgeVerificationRetryPolicyExhausted?: number;
  readonly bridgeVerificationRetryPolicyIntegrityBlocked?: number;
  readonly bridgeVerificationRetryPolicyZeroBudgetBlocked?: number;
  readonly bridgeVerificationRetryFocusCounts?: Readonly<Record<string, number>>;
  readonly bridgeVerificationRetryStoppedReasonCounts?: Readonly<Record<string, number>>;
  readonly bridgeVerificationAssetGroundingExpectedTrials?: number;
  readonly bridgeVerificationAssetGroundingMatchedTrials?: number;
  readonly bridgeVerificationAssetGroundingMissingTrials?: number;
  readonly bridgeVerificationAssetGroundingExpectedTokens?: number;
  readonly bridgeVerificationAssetGroundingMatchedTokens?: number;
  readonly bridgeVerificationAssetGroundingMissingTokens?: number;
  readonly bridgeProgressTrials?: number;
  readonly bridgeProgressProcessRetries?: number;
  readonly bridgeProgressAttemptTimeouts?: number;
  readonly bridgeProgressBridgeRetries?: number;
  readonly bridgeProgressDone?: number;
  readonly bridgeProgressFailed?: number;
  readonly bridgeAssetGroundingPreflightTrials?: number;
  readonly bridgeAssetGroundingPreflightCount?: number;
  readonly bridgeAssetGroundingPreflightSucceeded?: number;
  readonly bridgeAssetGroundingPreflightFailed?: number;
  readonly attemptStrategyCounts?: Readonly<Record<string, number>>;
  readonly attemptStrategyDistinctCount?: number;
  readonly attemptStrategyMissingTrials?: number;
  readonly attemptStrategyPassAt5Tasks?: number;
  readonly attemptStrategyDiversePassAt5Tasks?: number;
  readonly attemptStrategyCollapsedPassAt5Tasks?: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly benchmarkPrivate: true;
}

export interface TerminalBenchOfficialRunImportOptions {
  readonly runDir: string;
  readonly manifest?: TerminalBenchOfficialRunManifest;
}

export interface TerminalBenchOfficialRunEvidence {
  readonly id: string;
  readonly importedAt: string;
  readonly runDir: string;
  readonly resultsPath: string;
  readonly metadataPath: string;
  readonly manifest?: TerminalBenchOfficialRunManifest;
  readonly metadata: TerminalBenchOfficialRunMetadata;
  readonly summary: TerminalBenchOfficialRunSummary;
  readonly trials: readonly TerminalBenchOfficialTrialEvidence[];
  readonly integrity: {
    readonly officialResultsPresent: true;
    readonly metadataPresent: true;
    readonly benchmarkPrivate: true;
    readonly instructionsRedacted: true;
    readonly leaderboardCompatible?: boolean;
    readonly runKind?: TerminalBenchOfficialRunKind;
    readonly bridgeIntegrityViolations: number;
    readonly bridgeBlockedIntegrityAttempts?: number;
    readonly agentParity: {
      readonly required: boolean;
      readonly status: TerminalBenchOfficialAgentParityStatus;
    };
    readonly antiLeakNotes: readonly string[];
  };
}

export type TerminalBenchHarborRepairProofStatus = "ready" | "passed" | "failed" | "blocked";

export interface TerminalBenchHarborRepairProofTrialRef {
  readonly id?: string;
  readonly taskId: string;
  readonly trialName: string;
  readonly failureMode: string;
  readonly isResolved: boolean | null;
  readonly integrityViolations: number;
  readonly bridgeMetadataPath?: string;
  readonly codeWorker?: JsonObject;
}

export interface TerminalBenchHarborRepairProofRepairRef {
  readonly runId: string;
  readonly status: TerminalBenchRepairRunStatus;
  readonly providerId?: string;
  readonly sandboxMode?: string;
  readonly safeIntegrity?: boolean;
  readonly branchId?: string;
  readonly parentRunId?: string;
  readonly resumeFromRunId?: string;
  readonly inheritedSteps: number;
  readonly steps: number;
  readonly phases: readonly TerminalBenchLoopPhase[];
  readonly finalValidationPassed?: boolean;
  readonly pristineGraded?: boolean;
  readonly antiLeakChecksPassed?: boolean;
  readonly integrityFailed?: boolean;
  readonly integrityViolations: number;
  readonly traceIds: readonly string[];
  readonly runIds: readonly string[];
}

export interface TerminalBenchHarborRepairProofCommandSet {
  readonly officialImport: readonly string[];
  readonly repair: readonly string[];
  readonly proof: readonly string[];
}

export interface TerminalBenchHarborRepairProof {
  readonly protocol: "omega-terminal-bench-harbor-repair-proof/v0";
  readonly id: string;
  readonly createdAt: string;
  readonly status: TerminalBenchHarborRepairProofStatus;
  readonly evidenceId: string;
  readonly runDir: string;
  readonly runId: string;
  readonly dataset?: string;
  readonly datasetVersion?: string;
  readonly modelName?: string;
  readonly trial: TerminalBenchHarborRepairProofTrialRef;
  readonly repair?: TerminalBenchHarborRepairProofRepairRef;
  readonly gates: {
    readonly passed: boolean;
    readonly reasons: readonly string[];
    readonly maxIntegrityViolations: number;
    readonly requireUnresolvedSourceTrial: boolean;
    readonly requirePristineRepairGrade: boolean;
    readonly requireSafeRepairRuntime: boolean;
    readonly requiredRepairPhases: readonly TerminalBenchLoopPhase[];
  };
  readonly commands: TerminalBenchHarborRepairProofCommandSet;
  readonly integrity: {
    readonly benchmarkPrivate: true;
    readonly instructionsRedacted: true;
    readonly rawTrialInstructionImported: false;
    readonly zeroIntegrityRequired: boolean;
    readonly sourceBridgeIntegrityViolations: number;
    readonly sourceTrialIntegrityViolations: number;
    readonly repairIntegrityViolations: number;
    readonly antiLeakNotes: readonly string[];
  };
  readonly metadata?: JsonObject;
}

export interface TerminalBenchHarborRepairProofOptions {
  readonly evidence: TerminalBenchOfficialRunEvidence;
  readonly trialId?: string;
  readonly trialName?: string;
  readonly taskId?: string;
  readonly repairRecord?: TerminalBenchRepairRunRecord;
  readonly repairResult?: TerminalBenchRepairRunResult;
  readonly evidencePath?: string;
  readonly taskDir?: string;
  readonly repairStorePath?: string;
  readonly proofOut?: string;
  readonly maxIntegrityViolations?: number;
  readonly requireUnresolvedSourceTrial?: boolean;
  readonly requirePristineRepairGrade?: boolean;
  readonly requireSafeRepairRuntime?: boolean;
  readonly requiredRepairPhases?: readonly TerminalBenchLoopPhase[];
  readonly now?: string;
  readonly metadata?: JsonObject;
}

export type TerminalBenchOfficialRunExecutionStatus = "succeeded" | "failed";

export interface TerminalBenchOfficialRunExecutionReceiptLineage {
  readonly rootReceiptId: string;
  readonly parentReceiptId: string;
  readonly ancestorReceiptIds: readonly string[];
  readonly resumeDepth: number;
}

export interface TerminalBenchOfficialRunExecutionReceipt {
  readonly protocol: "omega-terminal-bench-official-run-execution-receipt/v0";
  readonly id: string;
  readonly createdAt: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly status: TerminalBenchOfficialRunExecutionStatus;
  readonly exitCode: number;
  readonly manifestId: string;
  readonly command: readonly string[];
  readonly displayCommand: string;
  readonly runnerEnvKeys: readonly string[];
  readonly agentEnvKeys: readonly string[];
  readonly verifierEnvKeys: readonly string[];
  readonly expectedRunDir?: string;
  readonly evidenceId?: string;
  readonly evidencePath?: string;
  readonly evalResultPath?: string;
  readonly dashboardPath?: string;
  readonly lineage?: TerminalBenchOfficialRunExecutionReceiptLineage;
  readonly integrity: {
    readonly officialHarness: true;
    readonly benchmarkPrivate: true;
    readonly commandEnvRedacted: true;
    readonly rawRunnerOutputCaptured: false;
    readonly importAttempted: boolean;
    readonly imported: boolean;
    readonly runKind: TerminalBenchOfficialRunKind;
    readonly leaderboardCompatible: boolean;
    readonly datasetPinned: boolean;
    readonly agentParity: {
      readonly required: boolean;
      readonly status: TerminalBenchOfficialAgentParityStatus;
    };
    readonly antiLeakNotes: readonly string[];
  };
  readonly metadata?: JsonObject;
}

export interface TerminalBenchOfficialRunExecutionReceiptInput {
  readonly manifest: TerminalBenchOfficialRunManifest;
  readonly command?: readonly string[];
  readonly startedAt: string;
  readonly endedAt: string;
  readonly exitCode: number;
  readonly expectedRunDir?: string;
  readonly importAttempted?: boolean;
  readonly evidence?: TerminalBenchOfficialRunEvidence;
  readonly evidencePath?: string;
  readonly evalResultPath?: string;
  readonly dashboardPath?: string;
  readonly previousReceipt?: TerminalBenchOfficialRunExecutionReceipt;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchOfficialGateOptions {
  readonly id?: string;
  readonly name?: string;
  readonly minAccuracy?: number;
  readonly minPassAtK?: Readonly<Record<string, number>>;
  readonly minResolvedTrials?: number;
  readonly maxUnresolvedTrials?: number;
  readonly requireLeaderboardCompatible?: boolean;
  readonly requireDatasetPinned?: boolean;
  readonly requireBridgeVerification?: boolean;
  readonly requireBridgeExecutedCommand?: boolean;
  readonly allowedRunKinds?: readonly TerminalBenchOfficialRunKind[];
  readonly maxFailureModeCounts?: Readonly<Record<string, number>>;
  readonly maxIntegrityViolations?: number;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchOfficialGateResult {
  readonly evalResult: EvalSuiteResult;
  readonly evidenceId: string;
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly thresholds: {
    readonly minAccuracy: number;
    readonly minPassAtK: Readonly<Record<string, number>>;
    readonly minResolvedTrials?: number;
    readonly maxUnresolvedTrials?: number;
    readonly requireLeaderboardCompatible: boolean;
    readonly requireDatasetPinned: boolean;
    readonly requireBridgeVerification: boolean;
    readonly requireBridgeExecutedCommand: boolean;
    readonly allowedRunKinds: readonly TerminalBenchOfficialRunKind[];
    readonly maxFailureModeCounts: Readonly<Record<string, number>>;
    readonly maxIntegrityViolations: number;
  };
}

export type TerminalBenchPolicyPresetId =
  | "local-smoke"
  | "public-subset"
  | "release-candidate"
  | "leaderboard-top5"
  | "leaderboard-strict";

export type TerminalBenchPolicyPresetScope = "local" | "public-subset" | "release" | "leaderboard";

export interface TerminalBenchPolicyPreset {
  readonly id: TerminalBenchPolicyPresetId;
  readonly name: string;
  readonly scope: TerminalBenchPolicyPresetScope;
  readonly description: string;
  readonly officialRun: Partial<TerminalBenchOfficialRunOptions>;
  readonly officialGate: TerminalBenchOfficialGateOptions;
  readonly evidenceRequirements: readonly string[];
  readonly antiLeakNotes: readonly string[];
  readonly releaseGateRecommended: boolean;
}

export type TerminalBenchDashboardStatus = "ready" | "attention_required" | "insufficient_evidence";
export type TerminalBenchDashboardScoringStatus = "ready" | "attention_required" | "insufficient_evidence";
export type TerminalBenchDashboardScoringMetric = "accuracy" | `pass@${number}`;

export interface TerminalBenchDashboardInput {
  readonly officialEvidence?: readonly TerminalBenchOfficialRunEvidence[];
  readonly officialGates?: readonly TerminalBenchOfficialGateResult[];
  readonly officialEvalResults?: readonly EvalSuiteResult[];
  readonly repairRecords?: readonly TerminalBenchRepairRunRecord[];
  readonly repairCheckpoints?: readonly TerminalBenchRepairCheckpoint[];
  readonly workspaceSnapshots?: readonly TerminalBenchWorkspaceSnapshot[];
  readonly scheduledRuns?: readonly TerminalBenchScheduledRunRecord[];
  readonly harborRepairProofs?: readonly TerminalBenchHarborRepairProof[];
  readonly policyPresets?: readonly TerminalBenchPolicyPreset[];
  readonly metadata?: JsonObject;
}

export interface TerminalBenchDashboard {
  readonly id: string;
  readonly generatedAt: string;
  readonly status: TerminalBenchDashboardStatus;
  readonly reasons: readonly string[];
  readonly recommendations: readonly string[];
	  readonly official: {
	    readonly evidenceCount: number;
	    readonly totalTrials: number;
	    readonly resolvedTrials: number;
	    readonly unresolvedTrials: number;
	    readonly bestAccuracy: number;
	    readonly latestAccuracy?: number;
	    readonly bestPassAtK: Readonly<Record<string, number>>;
	    readonly latestPassAtK: Readonly<Record<string, number>>;
	    readonly leaderboardCompatibleRuns: number;
	    readonly publicSubsetRuns: number;
    readonly datasets: readonly string[];
    readonly runKinds: Readonly<Record<string, number>>;
    readonly bridgeVerification: {
      readonly passed: number;
      readonly failed: number;
      readonly missing: number;
      readonly executedCommandMatched?: number;
      readonly executedCommandMissing?: number;
      readonly executedCommandFailed?: number;
      readonly futureIntentFinalAnswers?: number;
      readonly generatedArtifactStubs?: number;
      readonly generatedArtifactStubTrials?: number;
      readonly attemptCount?: number;
      readonly retriedTrials?: number;
      readonly repairSucceeded?: number;
      readonly repairFailed?: number;
      readonly retryPolicyTrials?: number;
      readonly retryPolicyPlanCount?: number;
      readonly retryPolicyRetriesUsed?: number;
      readonly retryPolicyExhausted?: number;
      readonly retryPolicyIntegrityBlocked?: number;
      readonly retryPolicyZeroBudgetBlocked?: number;
      readonly retryFocusCounts?: Readonly<Record<string, number>>;
      readonly retryStoppedReasonCounts?: Readonly<Record<string, number>>;
      readonly assetGroundingExpectedTrials?: number;
      readonly assetGroundingMatchedTrials?: number;
      readonly assetGroundingMissingTrials?: number;
      readonly assetGroundingExpectedTokens?: number;
      readonly assetGroundingMatchedTokens?: number;
      readonly assetGroundingMissingTokens?: number;
      readonly progressTrials?: number;
      readonly progressProcessRetries?: number;
      readonly progressAttemptTimeouts?: number;
      readonly progressBridgeRetries?: number;
      readonly progressDone?: number;
      readonly progressFailed?: number;
    };
  };
  readonly gates: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly presetCounts: Readonly<Record<string, number>>;
    readonly failedReasons: readonly string[];
  };
  readonly repairs: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly error: number;
    readonly failureCategoryCounts: Readonly<Record<string, number>>;
  };
  readonly checkpoints: {
    readonly total: number;
    readonly resumable: number;
    readonly withWorkspaceSnapshots: number;
    readonly latestStatus?: TerminalBenchRepairCheckpointStatus;
  };
  readonly snapshots: {
    readonly total: number;
    readonly fileCount: number;
    readonly skippedCount: number;
    readonly totalBytes: number;
    readonly latestFingerprint?: string;
  };
  readonly scheduledRuns: {
    readonly total: number;
    readonly skipped: number;
    readonly planned: number;
    readonly started: number;
    readonly completed: number;
    readonly failed: number;
    readonly due: number;
    readonly latestStatus?: TerminalBenchScheduledRunRecordStatus;
    readonly latestRunId?: string;
    readonly latestEndedAt?: string;
    readonly presetCounts: Readonly<Record<string, number>>;
    readonly dueReasonCounts: Readonly<Record<string, number>>;
  };
  readonly harborRepairProofs: {
    readonly total: number;
    readonly passed: number;
    readonly ready: number;
    readonly failed: number;
    readonly blocked: number;
    readonly latestStatus?: TerminalBenchHarborRepairProofStatus;
    readonly latestProofId?: string;
    readonly latestTaskId?: string;
    readonly failedReasons: readonly string[];
    readonly safeRuntimeRequired: number;
	    readonly missingSafeRuntime: number;
	  };
	  readonly scoring: {
	    readonly targetPresetId?: string;
	    readonly targetScope?: TerminalBenchPolicyPresetScope;
	    readonly metric: TerminalBenchDashboardScoringMetric;
	    readonly currentScore: number;
	    readonly bestScore: number;
	    readonly requiredScore: number;
	    readonly gapToRequired: number;
	    readonly status: TerminalBenchDashboardScoringStatus;
	    readonly gateAttached: boolean;
	    readonly gatePassed: boolean;
	    readonly leaderboardCompatible: boolean;
	    readonly datasetPinned: boolean;
    readonly bridgeVerificationComplete: boolean;
    readonly bridgeExecutedCommandComplete: boolean;
    readonly futureIntentFinalAnswers?: number;
    readonly unresolvedTrials: number;
	    readonly blockers: readonly string[];
	    readonly nextAction: string;
	  };
	  readonly metadata?: JsonObject;
	}

export type TerminalBenchScheduleCadence = "manual" | "interval" | "hourly" | "daily" | "weekly" | "release";
export type TerminalBenchScheduledRunDueReason =
  | "forced"
  | "manual"
  | "release_event"
  | "never_run"
  | "interval_elapsed"
  | "not_due";

export interface TerminalBenchSchedule {
  readonly id: string;
  readonly presetId: TerminalBenchPolicyPresetId | string;
  readonly cadence: TerminalBenchScheduleCadence;
  readonly intervalMs?: number;
  readonly lastRunAt?: string;
  readonly outputDir?: string;
  readonly agent?: string;
  readonly agentImportPath?: string;
  readonly model?: string;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchScheduledRunPlanOptions {
  readonly schedule?: TerminalBenchSchedule;
  readonly scheduleId?: string;
  readonly presetId?: TerminalBenchPolicyPresetId | string;
  readonly cadence?: TerminalBenchScheduleCadence;
  readonly intervalMs?: number;
  readonly lastRunAt?: string;
  readonly outputDir?: string;
  readonly agent?: string;
  readonly agentImportPath?: string;
  readonly model?: string;
  readonly now?: string;
  readonly force?: boolean;
  readonly runId?: string;
  readonly officialRun?: TerminalBenchOfficialRunOptions;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchScheduledRunDueState {
  readonly due: boolean;
  readonly reason: TerminalBenchScheduledRunDueReason;
  readonly now: string;
  readonly lastRunAt?: string;
  readonly nextRunAt?: string;
  readonly elapsedMs?: number;
  readonly intervalMs?: number;
}

export interface TerminalBenchScheduledRunPlan {
  readonly id: string;
  readonly scheduleId: string;
  readonly presetId: string;
  readonly generatedAt: string;
  readonly dueState: TerminalBenchScheduledRunDueState;
  readonly due: boolean;
  readonly dueReason: string;
  readonly nextDueAt?: string;
  readonly runId: string;
  readonly outputDir: string;
  readonly paths: {
    readonly runDir: string;
    readonly planPath: string;
    readonly manifestPath: string;
    readonly receiptPath: string;
    readonly evidencePath: string;
    readonly evalResultPath: string;
    readonly dashboardPath: string;
  };
  readonly manifestPath: string;
  readonly receiptPath: string;
  readonly evidencePath: string;
  readonly evalResultPath: string;
  readonly dashboardPath: string;
  readonly manifest: TerminalBenchOfficialRunManifest;
  readonly commands: {
    readonly writeManifest: readonly string[];
    readonly dryRun: readonly string[];
    readonly runAndImport: readonly string[];
    readonly officialRun: readonly string[];
    readonly officialImport: readonly string[];
    readonly officialGate: readonly string[];
    readonly gate: readonly string[];
    readonly dashboard: readonly string[];
  };
  readonly releaseGateRecommended: boolean;
  readonly metadata?: JsonObject;
}

export type TerminalBenchScheduledRunPreflightStatus = "ready" | "warning" | "blocked";
export type TerminalBenchScheduledRunPreflightCheckStatus = "passed" | "warning" | "failed";

export interface TerminalBenchScheduledRunPreflightCheck {
  readonly id: string;
  readonly status: TerminalBenchScheduledRunPreflightCheckStatus;
  readonly message: string;
  readonly remediation?: string;
  readonly evidenceRef?: string;
}

export type TerminalBenchScheduledRunPreflightCredentialSource =
  | "host-env"
  | "runner-env-file"
  | "runner-env";

export interface TerminalBenchScheduledRunPreflightRunnerEnvFile {
  readonly path: string;
  readonly loaded?: boolean;
  readonly keys?: readonly string[];
  readonly error?: string;
}

export interface TerminalBenchScheduledRunPreflightModelCredential {
  readonly envKey: string;
  readonly available?: boolean;
  readonly source?: TerminalBenchScheduledRunPreflightCredentialSource;
}

export interface TerminalBenchScheduledRunPreflightOmegaBridgeBuild {
  readonly checked?: boolean;
  readonly ready?: boolean;
  readonly bridgePath?: string;
  readonly benchDistIndexPath?: string;
  readonly benchDistAssetPreflightPath?: string;
  readonly missingExports?: readonly string[];
  readonly error?: string;
}

export interface TerminalBenchScheduledRunPreflightOptions {
  readonly plan: TerminalBenchScheduledRunPlan;
  readonly allowNotDue?: boolean;
  readonly executableAvailable?: boolean;
  readonly runnerVersion?: string;
  readonly dockerAvailable?: boolean;
  readonly dockerDaemonAvailable?: boolean;
  readonly dockerVersion?: string;
  readonly outputDirectoryWritable?: boolean;
  readonly outputDirectoryFresh?: boolean;
  readonly allowExistingOutputDir?: boolean;
  readonly harnessProvenanceVerified?: boolean;
  readonly datasetRevisionVerified?: boolean;
  readonly allowedRunKinds?: readonly TerminalBenchOfficialRunKind[];
  readonly runnerEnvFile?: TerminalBenchScheduledRunPreflightRunnerEnvFile;
  readonly modelCredential?: TerminalBenchScheduledRunPreflightModelCredential;
  readonly omegaBridgeBuild?: TerminalBenchScheduledRunPreflightOmegaBridgeBuild;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchScheduledRunPreflight {
  readonly id: string;
  readonly createdAt: string;
  readonly planId: string;
  readonly scheduleId: string;
  readonly presetId: string;
  readonly runId: string;
  readonly status: TerminalBenchScheduledRunPreflightStatus;
  readonly due: boolean;
  readonly dueReason: TerminalBenchScheduledRunDueReason;
  readonly allowNotDue: boolean;
  readonly leaderboardEligible: boolean;
  readonly command: readonly string[];
  readonly outputDir: string;
  readonly checks: readonly TerminalBenchScheduledRunPreflightCheck[];
  readonly findings: readonly TerminalBenchSubmissionPackageFinding[];
  readonly metadata?: JsonObject;
}

export type TerminalBenchScheduledRunRecordStatus =
  | "skipped"
  | "planned"
  | "started"
  | "completed"
  | "failed";

export interface TerminalBenchScheduledRunRecordInput {
  readonly plan: TerminalBenchScheduledRunPlan;
  readonly status?: TerminalBenchScheduledRunRecordStatus;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly exitCode?: number;
  readonly receiptPath?: string;
  readonly evidencePath?: string;
  readonly officialFailureFeedbackPath?: string;
  readonly attemptFeedbackPath?: string;
  readonly scoreLoopPath?: string;
  readonly top5PriorityPlanPath?: string;
  readonly evalResultPath?: string;
  readonly dashboardPath?: string;
  readonly controllerSummary?: JsonObject;
  readonly error?: string;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchScheduledRunRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly presetId: string;
  readonly runId: string;
  readonly status: TerminalBenchScheduledRunRecordStatus;
  readonly due: boolean;
  readonly dueReason: TerminalBenchScheduledRunDueReason;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly generatedAt: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly exitCode?: number;
  readonly receiptPath?: string;
  readonly evidencePath?: string;
  readonly officialFailureFeedbackPath?: string;
  readonly attemptFeedbackPath?: string;
  readonly scoreLoopPath?: string;
  readonly top5PriorityPlanPath?: string;
  readonly evalResultPath?: string;
  readonly dashboardPath?: string;
  readonly controllerSummary?: JsonObject;
  readonly error?: string;
  readonly plan: TerminalBenchScheduledRunPlan;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchScheduledRunRecordFilter {
  readonly scheduleId?: string;
  readonly presetId?: string;
  readonly runId?: string;
  readonly status?: TerminalBenchScheduledRunRecordStatus;
  readonly due?: boolean;
  readonly limit?: number;
}

export interface TerminalBenchScheduledRunRecordStore {
  save(input: TerminalBenchScheduledRunRecordInput): Promise<TerminalBenchScheduledRunRecord>;
  get(id: string): Promise<TerminalBenchScheduledRunRecord | undefined>;
  list(filter?: TerminalBenchScheduledRunRecordFilter): Promise<TerminalBenchScheduledRunRecord[]>;
  latest(filter?: TerminalBenchScheduledRunRecordFilter): Promise<TerminalBenchScheduledRunRecord | undefined>;
}

export interface TerminalBenchScheduledRunExecutorResult {
  readonly exitCode: number;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly receiptPath?: string;
  readonly evidencePath?: string;
  readonly officialFailureFeedbackPath?: string;
  readonly attemptFeedbackPath?: string;
  readonly scoreLoopPath?: string;
  readonly top5PriorityPlanPath?: string;
  readonly evalResultPath?: string;
  readonly dashboardPath?: string;
  readonly controllerSummary?: JsonObject;
  readonly error?: string;
  readonly metadata?: JsonObject;
}

export type TerminalBenchScheduledRunExecutor = (
  plan: TerminalBenchScheduledRunPlan
) => Promise<TerminalBenchScheduledRunExecutorResult> | TerminalBenchScheduledRunExecutorResult;

export interface TerminalBenchScheduledRunCycleOptions extends TerminalBenchScheduledRunPlanOptions {
  readonly plan?: TerminalBenchScheduledRunPlan;
  readonly execute?: boolean;
  readonly executor?: TerminalBenchScheduledRunExecutor;
  readonly runStore?: TerminalBenchScheduledRunRecordStore;
  readonly recordSkippedRuns?: boolean;
  readonly recordPlannedRuns?: boolean;
}

export type TerminalBenchSubmissionPackageStatus = "ready" | "review_required" | "blocked";
export type TerminalBenchSubmissionPackageFindingSeverity = "info" | "warning" | "critical";
export type TerminalBenchSubmissionPackageArtifactKind =
  | "metadata"
  | "config"
  | "trial_result"
  | "manifest"
  | "evidence"
  | "gate"
  | "dashboard"
  | "scheduled_run_record"
  | "omega_proof";

export interface TerminalBenchSubmissionModelMetadata {
  readonly modelName: string;
  readonly modelProvider: string;
  readonly modelDisplayName: string;
  readonly modelOrgDisplayName: string;
}

export interface TerminalBenchSubmissionPackageOptions {
  readonly evidence: TerminalBenchOfficialRunEvidence;
  readonly manifest?: TerminalBenchOfficialRunManifest;
  readonly agentUrl: string;
  readonly agentDisplayName: string;
  readonly agentOrgDisplayName: string;
  readonly models: readonly TerminalBenchSubmissionModelMetadata[];
  readonly agentSlug?: string;
  readonly modelSlugs?: readonly string[];
  readonly jobId?: string;
  readonly targetRoot?: string;
  readonly manifestPath?: string;
  readonly evidencePath?: string;
  readonly gatePath?: string;
  readonly dashboard?: TerminalBenchDashboard;
  readonly dashboardPath?: string;
  readonly scheduledRunRecordPath?: string;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchSubmissionPackageMaterializeOptions {
  readonly destinationRoot?: string;
  readonly overwrite?: boolean;
  readonly dryRun?: boolean;
  readonly includeOptionalProofArtifacts?: boolean;
  readonly allowBlockedPackage?: boolean;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchSubmissionPackageArtifact {
  readonly kind: TerminalBenchSubmissionPackageArtifactKind;
  readonly targetPath: string;
  readonly sourcePath?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly exists: boolean;
  readonly required: boolean;
  readonly benchmarkPrivate: boolean;
  readonly generated: boolean;
  readonly description: string;
}

export interface TerminalBenchSubmissionPackageFinding {
  readonly id: string;
  readonly severity: TerminalBenchSubmissionPackageFindingSeverity;
  readonly message: string;
  readonly remediation: string;
  readonly evidenceRef?: string;
}

export interface TerminalBenchSubmissionPackage {
  readonly id: string;
  readonly createdAt: string;
  readonly status: TerminalBenchSubmissionPackageStatus;
  readonly targetRoot: string;
  readonly submissionPath: string;
  readonly jobPath: string;
  readonly agentSlug: string;
  readonly modelSlugs: readonly string[];
  readonly jobId: string;
  readonly metadataYaml: string;
  readonly configJson: string;
  readonly artifacts: readonly TerminalBenchSubmissionPackageArtifact[];
  readonly findings: readonly TerminalBenchSubmissionPackageFinding[];
  readonly validationRules: readonly string[];
  readonly trialCountByTask: Readonly<Record<string, number>>;
  readonly official: {
    readonly evidenceId: string;
    readonly runId: string;
    readonly runKind?: TerminalBenchOfficialRunKind;
    readonly leaderboardCompatible?: boolean;
    readonly dataset?: string;
    readonly totalTrials: number;
    readonly resolvedTrials: number;
    readonly accuracy: number;
    readonly bridgeVerification: {
      readonly passed: number;
      readonly failed: number;
      readonly missing: number;
      readonly futureIntentFinalAnswers?: number;
      readonly generatedArtifactStubs?: number;
      readonly generatedArtifactStubTrials?: number;
      readonly retryPolicyTrials?: number;
      readonly retryPolicyPlanCount?: number;
      readonly retryPolicyRetriesUsed?: number;
      readonly retryPolicyExhausted?: number;
      readonly retryPolicyIntegrityBlocked?: number;
      readonly retryPolicyZeroBudgetBlocked?: number;
      readonly retryFocusCounts?: Readonly<Record<string, number>>;
      readonly retryStoppedReasonCounts?: Readonly<Record<string, number>>;
    };
  };
  readonly antiLeak: {
    readonly benchmarkPrivate: true;
    readonly instructionsRedacted: boolean;
    readonly includesTaskInstructions: false;
    readonly notes: readonly string[];
  };
  readonly metadata?: JsonObject;
}

export type TerminalBenchSubmissionMaterializationStatus = "materialized" | "planned" | "blocked";
export type TerminalBenchSubmissionMaterializedArtifactAction = "write" | "copy";

export interface TerminalBenchSubmissionMaterializedArtifact {
  readonly kind: TerminalBenchSubmissionPackageArtifactKind;
  readonly action: TerminalBenchSubmissionMaterializedArtifactAction;
  readonly targetPath: string;
  readonly absolutePath: string;
  readonly sourcePath?: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly generated: boolean;
  readonly benchmarkPrivate: boolean;
}

export interface TerminalBenchSubmissionMaterialization {
  readonly id: string;
  readonly packageId: string;
  readonly createdAt: string;
  readonly status: TerminalBenchSubmissionMaterializationStatus;
  readonly destinationRoot: string;
  readonly includeOptionalProofArtifacts: boolean;
  readonly dryRun: boolean;
  readonly overwrite: boolean;
  readonly artifacts: readonly TerminalBenchSubmissionMaterializedArtifact[];
  readonly findings: readonly TerminalBenchSubmissionPackageFinding[];
  readonly metadata?: JsonObject;
}

export type TerminalBenchSubmissionTransportStatus = "ready" | "review_required" | "blocked";
export type TerminalBenchSubmissionTransportKind = "git_pr";

export interface TerminalBenchSubmissionTransportCommand {
  readonly id: string;
  readonly description: string;
  readonly cwd?: string;
  readonly command: readonly string[];
}

export interface TerminalBenchSubmissionTransportPlanOptions {
  readonly submissionPackage: TerminalBenchSubmissionPackage;
  readonly materialization: TerminalBenchSubmissionMaterialization;
  readonly repositoryUrl?: string;
  readonly localRepositoryPath?: string;
  readonly remoteName?: string;
  readonly baseBranch?: string;
  readonly branchName?: string;
  readonly commitMessage?: string;
  readonly pullRequestTitle?: string;
  readonly allowReviewRequiredPackage?: boolean;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchSubmissionTransportPlan {
  readonly id: string;
  readonly createdAt: string;
  readonly status: TerminalBenchSubmissionTransportStatus;
  readonly kind: TerminalBenchSubmissionTransportKind;
  readonly packageId: string;
  readonly materializationId: string;
  readonly repositoryUrl: string;
  readonly localRepositoryPath: string;
  readonly remoteName: string;
  readonly baseBranch: string;
  readonly branchName: string;
  readonly submissionPath: string;
  readonly materializedSubmissionPath: string;
  readonly repositorySubmissionPath: string;
  readonly commitMessage: string;
  readonly pullRequestTitle: string;
  readonly pullRequestInstructions: readonly string[];
  readonly commands: readonly TerminalBenchSubmissionTransportCommand[];
  readonly findings: readonly TerminalBenchSubmissionPackageFinding[];
  readonly metadata?: JsonObject;
}

export type TerminalBenchSubmissionTransportExecutionStatus =
  | "planned"
  | "completed"
  | "partial"
  | "failed"
  | "blocked";

export interface TerminalBenchSubmissionTransportCommandExecutionResult {
  readonly id: string;
  readonly description: string;
  readonly command: readonly string[];
  readonly skipped: boolean;
  readonly skipReason?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string;
}

export interface TerminalBenchSubmissionTransportCommandExecutorResult {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
}

export type TerminalBenchSubmissionTransportCommandExecutor = (
  command: TerminalBenchSubmissionTransportCommand
) => Promise<TerminalBenchSubmissionTransportCommandExecutorResult> | TerminalBenchSubmissionTransportCommandExecutorResult;

export interface TerminalBenchSubmissionTransportExecutionOptions {
  readonly plan: TerminalBenchSubmissionTransportPlan;
  readonly execute?: boolean;
  readonly allowPush?: boolean;
  readonly allowReviewRequiredPlan?: boolean;
  readonly commandIds?: readonly string[];
  readonly stopOnFailure?: boolean;
  readonly executor?: TerminalBenchSubmissionTransportCommandExecutor;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchSubmissionTransportExecution {
  readonly id: string;
  readonly createdAt: string;
  readonly planId: string;
  readonly status: TerminalBenchSubmissionTransportExecutionStatus;
  readonly execute: boolean;
  readonly allowPush: boolean;
  readonly selectedCommandIds: readonly string[];
  readonly commandResults: readonly TerminalBenchSubmissionTransportCommandExecutionResult[];
  readonly findings: readonly TerminalBenchSubmissionPackageFinding[];
  readonly metadata?: JsonObject;
}

export type TerminalBenchSubmissionRemoteStatus = "ready" | "review_required" | "blocked";
export type TerminalBenchSubmissionRemoteKind = "hub_cli_pr";

export interface TerminalBenchSubmissionRemotePlanOptions {
  readonly submissionPackage: TerminalBenchSubmissionPackage;
  readonly materialization: TerminalBenchSubmissionMaterialization;
  readonly repositoryId?: string;
  readonly repoType?: "dataset";
  readonly localPath?: string;
  readonly pathInRepo?: string;
  readonly commitMessage?: string;
  readonly commitDescription?: string;
  readonly tokenEnvVar?: string;
  readonly allowedRepositoryIds?: readonly string[];
  readonly allowReviewRequiredPackage?: boolean;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchSubmissionRemotePlan {
  readonly id: string;
  readonly createdAt: string;
  readonly status: TerminalBenchSubmissionRemoteStatus;
  readonly kind: TerminalBenchSubmissionRemoteKind;
  readonly packageId: string;
  readonly materializationId: string;
  readonly repositoryId: string;
  readonly repoType: "dataset";
  readonly localPath: string;
  readonly pathInRepo: string;
  readonly tokenEnvVar: string;
  readonly allowedRepositoryIds: readonly string[];
  readonly commitMessage: string;
  readonly commitDescription: string;
  readonly pullRequestInstructions: readonly string[];
  readonly commands: readonly TerminalBenchSubmissionTransportCommand[];
  readonly findings: readonly TerminalBenchSubmissionPackageFinding[];
  readonly metadata?: JsonObject;
}

export interface TerminalBenchSubmissionRemoteExecutionOptions {
  readonly plan: TerminalBenchSubmissionRemotePlan;
  readonly execute?: boolean;
  readonly allowRemote?: boolean;
  readonly allowReviewRequiredPlan?: boolean;
  readonly commandIds?: readonly string[];
  readonly stopOnFailure?: boolean;
  readonly executor?: TerminalBenchSubmissionTransportCommandExecutor;
  readonly metadata?: JsonObject;
}

export interface TerminalBenchSubmissionRemoteExecution {
  readonly id: string;
  readonly createdAt: string;
  readonly planId: string;
  readonly status: TerminalBenchSubmissionTransportExecutionStatus;
  readonly execute: boolean;
  readonly allowRemote: boolean;
  readonly selectedCommandIds: readonly string[];
  readonly commandResults: readonly TerminalBenchSubmissionTransportCommandExecutionResult[];
  readonly findings: readonly TerminalBenchSubmissionPackageFinding[];
  readonly metadata?: JsonObject;
}
