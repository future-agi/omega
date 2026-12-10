import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { nowIso, type EvalSuiteResult, type JsonObject, type JsonValue } from "@omega/core";

export const OMEGA_SIA_REFERENCE_MANIFEST_PROTOCOL = "omega-sia-reference-run-manifest/v0" as const;
export const OMEGA_SIA_TASK_INSPECTION_PROTOCOL = "omega-sia-task-inspection/v0" as const;
export const OMEGA_SIA_REFERENCE_EVIDENCE_PROTOCOL = "omega-sia-reference-run-evidence/v0" as const;
export const OMEGA_SIA_REFERENCE_SOURCE_URL = "https://github.com/hexo-ai/sia" as const;
export const OMEGA_SIA_REFERENCE_SOURCE_COMMIT = "cb8492f" as const;

export const SIA_BUNDLED_TASKS = ["gpqa", "lawbench", "longcot-chess", "spaceship-titanic"] as const;

export type SiaBundledTaskName = (typeof SIA_BUNDLED_TASKS)[number];
export type SiaBackend = "claude" | "openhands";
export type SiaReferenceRunMode = "bundled-task" | "external-task";
export type SiaMetricDirection = "higher-is-better" | "lower-is-better";
export type SiaGenerationStatus = "evaluated" | "executed" | "generated" | "incomplete";
export type SiaExecutionLogFormat = "single" | "multi-trajectory" | "missing";

export interface SiaReferenceRunManifestOptions {
  readonly task?: SiaBundledTaskName;
  readonly taskDir?: string;
  readonly maxGenerations?: number;
  readonly runId?: number | string;
  readonly backend?: SiaBackend;
  readonly metaModel?: string;
  readonly taskModel?: string;
  readonly siaExecutable?: string;
  readonly workingDirectory?: string;
  readonly extraArgs?: readonly string[];
  readonly env?: readonly string[];
  readonly sourceRepository?: SiaReferenceSourceRepository;
}

export interface SiaReferenceSourceRepository {
  readonly url: string;
  readonly commit?: string;
}

export interface SiaReferenceRunManifest {
  readonly protocol: typeof OMEGA_SIA_REFERENCE_MANIFEST_PROTOCOL;
  readonly id: string;
  readonly createdAt: string;
  readonly mode: SiaReferenceRunMode;
  readonly task?: SiaBundledTaskName;
  readonly taskDir?: string;
  readonly maxGenerations: number;
  readonly runId: string;
  readonly backend: SiaBackend;
  readonly metaModel?: string;
  readonly taskModel?: string;
  readonly executable: string;
  readonly command: readonly string[];
  readonly workingDirectory?: string;
  readonly env: readonly string[];
  readonly sourceRepository: SiaReferenceSourceRepository;
  readonly artifactContract: SiaReferenceArtifactContract;
  readonly integrity: SiaReferenceRunIntegrity;
}

export interface SiaReferenceArtifactContract {
  readonly runDirectoryPattern: "runs/run_<run_id>";
  readonly generationDirectoryPattern: "gen_<n>";
  readonly requiredGenerationArtifacts: readonly string[];
  readonly optionalGenerationArtifacts: readonly string[];
  readonly evaluationCommand: "python evaluate.py --gen-dir <gen_dir>";
}

export interface SiaReferenceRunIntegrity {
  readonly sourceReference: string;
  readonly benchmarkPrivate: boolean;
  readonly requiresExternalRunner: boolean;
  readonly requiresModelCredentials: boolean;
  readonly commandIsDryPlan: boolean;
  readonly publicPrivateSplitRequired: boolean;
  readonly antiLeakNotes: readonly string[];
}

export interface SiaTaskInspectionOptions {
  readonly taskDir: string;
  readonly taskId?: string;
  readonly sharedDir?: string;
}

export interface SiaTaskInspection {
  readonly protocol: typeof OMEGA_SIA_TASK_INSPECTION_PROTOCOL;
  readonly id: string;
  readonly inspectedAt: string;
  readonly taskId: string;
  readonly taskDir: string;
  readonly ready: boolean;
  readonly requiredFiles: Readonly<Record<string, SiaTaskFileInspection>>;
  readonly optionalFiles: Readonly<Record<string, SiaTaskFileInspection>>;
  readonly publicFiles: readonly string[];
  readonly privateDataPresent: boolean;
  readonly trainingDataPresent: boolean;
  readonly findings: readonly string[];
  readonly integrity: {
    readonly publicPrivateSplitPresent: boolean;
    readonly privateDataNotRead: true;
    readonly taskDescriptionSha256?: string;
    readonly referenceAgentSha256?: string;
  };
}

export interface SiaTaskFileInspection {
  readonly path: string;
  readonly present: boolean;
  readonly sha256?: string;
  readonly bytes?: number;
}

export interface SiaReferenceRunImportOptions {
  readonly runDir: string;
  readonly taskInspection?: SiaTaskInspection;
  readonly manifest?: SiaReferenceRunManifest;
  readonly primaryMetric?: string;
  readonly metricDirection?: SiaMetricDirection;
  readonly sourceRepository?: SiaReferenceSourceRepository;
}

export interface SiaReferenceRunEvidence {
  readonly protocol: typeof OMEGA_SIA_REFERENCE_EVIDENCE_PROTOCOL;
  readonly id: string;
  readonly importedAt: string;
  readonly runDir: string;
  readonly runId: string;
  readonly taskId?: string;
  readonly manifest?: SiaReferenceRunManifest;
  readonly taskInspection?: SiaTaskInspection;
  readonly sourceRepository: SiaReferenceSourceRepository;
  readonly summary: SiaReferenceRunSummary;
  readonly generations: readonly SiaGenerationEvidence[];
  readonly integrity: SiaReferenceEvidenceIntegrity;
}

export interface SiaReferenceRunSummary {
  readonly totalGenerations: number;
  readonly generatedGenerations: number;
  readonly executedGenerations: number;
  readonly evaluatedGenerations: number;
  readonly primaryMetric?: string;
  readonly metricDirection?: SiaMetricDirection;
  readonly firstMetricValue?: number;
  readonly latestMetricValue?: number;
  readonly bestMetricValue?: number;
  readonly bestGeneration?: number;
  readonly improvementDelta?: number;
  readonly statusCounts: Readonly<Record<SiaGenerationStatus, number>>;
}

export interface SiaGenerationEvidence {
  readonly generation: number;
  readonly genDir: string;
  readonly status: SiaGenerationStatus;
  readonly targetAgent?: SiaArtifactRef;
  readonly improvement?: SiaArtifactRef;
  readonly results?: SiaResultsEvidence;
  readonly executionLog: SiaExecutionLogEvidence;
}

export interface SiaArtifactRef {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface SiaResultsEvidence extends SiaArtifactRef {
  readonly metrics: Readonly<Record<string, number>>;
  readonly scalarKeys: readonly string[];
}

export interface SiaExecutionLogEvidence {
  readonly format: SiaExecutionLogFormat;
  readonly files: readonly SiaArtifactRef[];
  readonly trajectoryCount: number;
  readonly parseErrors: readonly string[];
}

export interface SiaReferenceEvidenceIntegrity {
  readonly benchmarkPrivate: boolean;
  readonly privateDataNotImported: boolean;
  readonly executionLogsHashed: boolean;
  readonly resultMetricsOnly: boolean;
  readonly publicPrivateSplitPresent?: boolean;
  readonly artifactPolicy: readonly string[];
}

export interface SiaReferenceGateOptions {
  readonly id?: string;
  readonly name?: string;
  readonly primaryMetric?: string;
  readonly metricDirection?: SiaMetricDirection;
  readonly minGenerations?: number;
  readonly minEvaluatedGenerations?: number;
  readonly minPrimaryMetric?: number;
  readonly maxPrimaryMetric?: number;
  readonly requireImprovement?: boolean;
  readonly metadata?: JsonObject;
}

export interface SiaReferenceGateResult {
  readonly evalResult: EvalSuiteResult;
  readonly evidenceId: string;
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly thresholds: {
    readonly primaryMetric?: string;
    readonly metricDirection?: SiaMetricDirection;
    readonly minGenerations: number;
    readonly minEvaluatedGenerations: number;
    readonly minPrimaryMetric?: number;
    readonly maxPrimaryMetric?: number;
    readonly requireImprovement: boolean;
  };
}

export function createSiaReferenceRunManifest(options: SiaReferenceRunManifestOptions): SiaReferenceRunManifest {
  const hasTask = options.task !== undefined;
  const hasTaskDir = options.taskDir !== undefined;
  if (hasTask === hasTaskDir) {
    throw new Error("SIA reference manifest requires exactly one of task or taskDir.");
  }
  const executable = nonEmptyText(options.siaExecutable ?? "sia", "siaExecutable");
  const maxGenerations = positiveInteger(options.maxGenerations ?? 5, "maxGenerations");
  const runId = nonEmptyText(String(options.runId ?? 1), "runId");
  const backend = options.backend ?? "claude";
  const env = uniqueTextList(options.env ?? [], "env");
  const extraArgs = textList(options.extraArgs ?? [], "extraArgs");
  const command = [executable];
  if (options.task !== undefined) {
    command.push("--task", options.task);
  } else {
    command.push("--task_dir", path.resolve(nonEmptyText(options.taskDir, "taskDir")));
  }
  command.push("--max_gen", String(maxGenerations), "--run_id", runId, "--backend", backend);
  appendOption(command, "--meta_model", options.metaModel);
  appendOption(command, "--task_model", options.taskModel);
  command.push(...extraArgs);

  const sourceRepository = options.sourceRepository ?? {
    url: OMEGA_SIA_REFERENCE_SOURCE_URL,
    commit: OMEGA_SIA_REFERENCE_SOURCE_COMMIT
  };
  const id = `sia_ref_manifest_${hashStrings([
    ...command,
    options.workingDirectory ?? "",
    sourceRepository.url,
    sourceRepository.commit ?? ""
  ]).slice(0, 16)}`;
  return {
    protocol: OMEGA_SIA_REFERENCE_MANIFEST_PROTOCOL,
    id,
    createdAt: nowIso(),
    mode: options.task !== undefined ? "bundled-task" : "external-task",
    ...(options.task !== undefined ? { task: options.task } : {}),
    ...(options.taskDir !== undefined ? { taskDir: path.resolve(options.taskDir) } : {}),
    maxGenerations,
    runId,
    backend,
    ...(options.metaModel !== undefined ? { metaModel: options.metaModel } : {}),
    ...(options.taskModel !== undefined ? { taskModel: options.taskModel } : {}),
    executable,
    command,
    ...(options.workingDirectory !== undefined ? { workingDirectory: path.resolve(options.workingDirectory) } : {}),
    env,
    sourceRepository,
    artifactContract: {
      runDirectoryPattern: "runs/run_<run_id>",
      generationDirectoryPattern: "gen_<n>",
      requiredGenerationArtifacts: ["target_agent.py", "agent_execution.json or agent_execution/execution_q*.json"],
      optionalGenerationArtifacts: ["results.json", "improvement.md", "evaluation.log"],
      evaluationCommand: "python evaluate.py --gen-dir <gen_dir>"
    },
    integrity: {
      sourceReference: `${sourceRepository.url}${sourceRepository.commit !== undefined ? `@${sourceRepository.commit}` : ""}`,
      benchmarkPrivate: true,
      requiresExternalRunner: true,
      requiresModelCredentials: true,
      commandIsDryPlan: true,
      publicPrivateSplitRequired: true,
      antiLeakNotes: [
        "SIA tasks must keep data/public visible to target agents and data/private reserved for evaluate.py.",
        "This manifest is a command plan; live execution requires user-provided model credentials and external runner installation.",
        "Imported Omega evidence hashes execution logs and imports result metrics instead of copying raw trajectories or private data."
      ]
    }
  };
}

export async function inspectSiaTaskDirectory(options: SiaTaskInspectionOptions): Promise<SiaTaskInspection> {
  const taskDir = path.resolve(options.taskDir);
  const taskId = options.taskId ?? path.basename(taskDir);
  const requiredFiles = {
    taskMd: await inspectFile(path.join(taskDir, "data/public/task.md"), true),
    referenceTargetAgent: await inspectFile(path.join(taskDir, "reference/reference_target_agent.py"), true),
    sampleTaskDescriptions: await inspectFile(path.join(taskDir, "reference/SAMPLE_TASK_DESCRIPTIONS.md"), true)
  };
  const optionalFiles = {
    evaluatePy: await inspectFile(path.join(taskDir, "data/public/evaluate.py"), true),
    sharedSampleExecution: await inspectFile(
      options.sharedDir !== undefined
        ? path.join(path.resolve(options.sharedDir), "sample_agent_execution.json")
        : path.join(path.dirname(taskDir), "_shared/sample_agent_execution.json"),
      true
    )
  };
  const publicDir = path.join(taskDir, "data/public");
  const privateDir = path.join(taskDir, "data/private");
  const trainingDir = path.join(taskDir, "data/training_data");
  const publicFiles = await listRelativeFiles(publicDir);
  const privateDataPresent = await isDirectory(privateDir);
  const trainingDataPresent = await isDirectory(trainingDir);
  const findings = taskFindings(requiredFiles, optionalFiles, {
    publicFiles,
    privateDataPresent
  });
  const taskDescriptionSha256 = requiredFiles.taskMd.sha256;
  const referenceAgentSha256 = requiredFiles.referenceTargetAgent.sha256;
  return {
    protocol: OMEGA_SIA_TASK_INSPECTION_PROTOCOL,
    id: `sia_task_${hashStrings([taskDir, taskId, JSON.stringify(requiredFiles), JSON.stringify(optionalFiles)]).slice(0, 16)}`,
    inspectedAt: nowIso(),
    taskId,
    taskDir,
    ready: findings.filter((finding) => finding.startsWith("missing required")).length === 0,
    requiredFiles,
    optionalFiles,
    publicFiles,
    privateDataPresent,
    trainingDataPresent,
    findings,
    integrity: {
      publicPrivateSplitPresent: publicFiles.length > 0 && privateDataPresent,
      privateDataNotRead: true,
      ...(taskDescriptionSha256 !== undefined ? { taskDescriptionSha256 } : {}),
      ...(referenceAgentSha256 !== undefined ? { referenceAgentSha256 } : {})
    }
  };
}

export async function importSiaReferenceRunEvidence(
  options: SiaReferenceRunImportOptions
): Promise<SiaReferenceRunEvidence> {
  const runDir = path.resolve(options.runDir);
  const generations = await readSiaGenerations(runDir);
  const sourceRepository = options.sourceRepository ?? options.manifest?.sourceRepository ?? {
    url: OMEGA_SIA_REFERENCE_SOURCE_URL,
    commit: OMEGA_SIA_REFERENCE_SOURCE_COMMIT
  };
  const metric = choosePrimaryMetric(generations, options.primaryMetric);
  const metricDirection = options.metricDirection ?? inferMetricDirection(metric);
  const summary = summarizeSiaGenerations(generations, metric, metricDirection);
  const runId = runIdFromPath(runDir);
  const id = `sia_ref_evidence_${hashStrings([
    runDir,
    runId,
    JSON.stringify(summary),
    sourceRepository.url,
    sourceRepository.commit ?? ""
  ]).slice(0, 16)}`;
  return {
    protocol: OMEGA_SIA_REFERENCE_EVIDENCE_PROTOCOL,
    id,
    importedAt: nowIso(),
    runDir,
    runId,
    ...(options.taskInspection !== undefined ? { taskId: options.taskInspection.taskId } : {}),
    ...(options.manifest !== undefined ? { manifest: options.manifest } : {}),
    ...(options.taskInspection !== undefined ? { taskInspection: options.taskInspection } : {}),
    sourceRepository,
    summary,
    generations,
    integrity: {
      benchmarkPrivate: true,
      privateDataNotImported: true,
      executionLogsHashed: true,
      resultMetricsOnly: true,
      ...(options.taskInspection !== undefined
        ? { publicPrivateSplitPresent: options.taskInspection.integrity.publicPrivateSplitPresent }
        : {}),
      artifactPolicy: [
        "Generation target agents, improvement notes, execution logs, and results are referenced by path and hash.",
        "Raw execution trajectories and private evaluation data are not copied into this evidence object.",
        "Metric gates should be treated as benchmark-private until task retention and contamination policy is reviewed."
      ]
    }
  };
}

export function createSiaReferenceGateResult(
  evidence: SiaReferenceRunEvidence,
  options: SiaReferenceGateOptions = {}
): SiaReferenceGateResult {
  const primaryMetric = options.primaryMetric ?? evidence.summary.primaryMetric;
  const metricDirection = options.metricDirection ?? evidence.summary.metricDirection;
  const minGenerations = positiveInteger(options.minGenerations ?? 1, "minGenerations");
  const minEvaluatedGenerations = positiveInteger(options.minEvaluatedGenerations ?? 1, "minEvaluatedGenerations");
  const minPrimaryMetric = optionalFiniteNumber(options.minPrimaryMetric, "minPrimaryMetric");
  const maxPrimaryMetric = optionalFiniteNumber(options.maxPrimaryMetric, "maxPrimaryMetric");
  const requireImprovement = options.requireImprovement === true;
  const thresholds = compact({
    ...(primaryMetric !== undefined ? { primaryMetric } : {}),
    ...(metricDirection !== undefined ? { metricDirection } : {}),
    minGenerations,
    minEvaluatedGenerations,
    ...(minPrimaryMetric !== undefined ? { minPrimaryMetric } : {}),
    ...(maxPrimaryMetric !== undefined ? { maxPrimaryMetric } : {}),
    requireImprovement
  }) as SiaReferenceGateResult["thresholds"];
  const reasons = siaGateReasons(evidence, thresholds);
  const passed = reasons.length === 0;
  const evalResult: EvalSuiteResult = {
    id: options.id ?? `sia-reference-${evidence.runId}`,
    name: options.name ?? `SIA reference gate: ${evidence.runId}`,
    passed,
    score: evidence.summary.bestMetricValue ?? 0,
    passedCases: passed ? 1 : 0,
    failedCases: passed ? 0 : 1,
    caseResults: [],
    metadata: compact({
      ...(options.metadata ?? {}),
      source: "sia-reference",
      evidenceId: evidence.id,
      runId: evidence.runId,
      runDir: evidence.runDir,
      taskId: evidence.taskId,
      totalGenerations: evidence.summary.totalGenerations,
      generatedGenerations: evidence.summary.generatedGenerations,
      executedGenerations: evidence.summary.executedGenerations,
      evaluatedGenerations: evidence.summary.evaluatedGenerations,
      primaryMetric,
      metricDirection,
      firstMetricValue: evidence.summary.firstMetricValue,
      latestMetricValue: evidence.summary.latestMetricValue,
      bestMetricValue: evidence.summary.bestMetricValue,
      bestGeneration: evidence.summary.bestGeneration,
      improvementDelta: evidence.summary.improvementDelta,
      statusCounts: evidence.summary.statusCounts,
      benchmarkPrivate: evidence.integrity.benchmarkPrivate,
      privateDataNotImported: evidence.integrity.privateDataNotImported,
      thresholds,
      failureReasons: reasons
    })
  };
  return {
    evalResult,
    evidenceId: evidence.id,
    passed,
    reasons,
    thresholds
  };
}

async function readSiaGenerations(runDir: string): Promise<SiaGenerationEvidence[]> {
  const entries = await readdir(runDir, { withFileTypes: true }).catch((error: unknown) => {
    throw new Error(`Unable to read SIA run directory ${runDir}: ${errorMessage(error)}`);
  });
  const generationDirs: Array<{ readonly generation: number; readonly genDir: string }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    const match = /^gen_(\d+)$/.exec(entry.name);
    if (match === null) {
      continue;
    }
    generationDirs.push({
      generation: Number(match[1]),
      genDir: path.join(runDir, entry.name)
    });
  }
  generationDirs.sort((left, right) => left.generation - right.generation);
  return Promise.all(generationDirs.map((generation) => readSiaGeneration(generation.generation, generation.genDir)));
}

async function readSiaGeneration(generation: number, genDir: string): Promise<SiaGenerationEvidence> {
  const targetAgent = await artifactRef(path.join(genDir, "target_agent.py"));
  const improvement = await artifactRef(path.join(genDir, "improvement.md"));
  const results = await readSiaResults(path.join(genDir, "results.json"));
  const executionLog = await readExecutionLog(genDir);
  const status = generationStatus({
    ...(targetAgent !== undefined ? { targetAgent } : {}),
    ...(results !== undefined ? { results } : {}),
    executionLog
  });
  return {
    generation,
    genDir,
    status,
    ...(targetAgent !== undefined ? { targetAgent } : {}),
    ...(improvement !== undefined ? { improvement } : {}),
    ...(results !== undefined ? { results } : {}),
    executionLog
  };
}

async function readSiaResults(filePath: string): Promise<SiaResultsEvidence | undefined> {
  const ref = await artifactRef(filePath);
  if (ref === undefined) {
    return undefined;
  }
  const raw = parseJsonObject(await readFile(filePath, "utf8"), filePath);
  const metrics = numericScalars(raw);
  return {
    ...ref,
    metrics,
    scalarKeys: Object.keys(metrics).sort()
  };
}

async function readExecutionLog(genDir: string): Promise<SiaExecutionLogEvidence> {
  const executionDir = path.join(genDir, "agent_execution");
  if (await isDirectory(executionDir)) {
    const files = (await readdir(executionDir))
      .filter((item) => /^execution_q\d+\.json$/.test(item))
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
    const refs = await Promise.all(files.map((file) => artifactRef(path.join(executionDir, file))));
    const presentRefs = refs.filter((item): item is SiaArtifactRef => item !== undefined);
    return {
      format: "multi-trajectory",
      files: presentRefs,
      trajectoryCount: presentRefs.length,
      parseErrors: await jsonParseErrors(presentRefs.map((item) => item.path))
    };
  }
  const single = await artifactRef(path.join(genDir, "agent_execution.json"));
  if (single !== undefined) {
    return {
      format: "single",
      files: [single],
      trajectoryCount: 1,
      parseErrors: await jsonParseErrors([single.path])
    };
  }
  return {
    format: "missing",
    files: [],
    trajectoryCount: 0,
    parseErrors: []
  };
}

function generationStatus(input: {
  readonly targetAgent?: SiaArtifactRef;
  readonly results?: SiaResultsEvidence;
  readonly executionLog: SiaExecutionLogEvidence;
}): SiaGenerationStatus {
  if (input.results !== undefined) {
    return "evaluated";
  }
  if (input.executionLog.format !== "missing") {
    return "executed";
  }
  if (input.targetAgent !== undefined) {
    return "generated";
  }
  return "incomplete";
}

function summarizeSiaGenerations(
  generations: readonly SiaGenerationEvidence[],
  primaryMetric: string | undefined,
  metricDirection: SiaMetricDirection | undefined
): SiaReferenceRunSummary {
  const values = primaryMetric === undefined
    ? []
    : generations
        .map((generation) => ({ generation: generation.generation, value: generation.results?.metrics[primaryMetric] }))
        .filter((item): item is { readonly generation: number; readonly value: number } => typeof item.value === "number");
  const firstMetricValue = values[0]?.value;
  const latestMetricValue = values[values.length - 1]?.value;
  const best = bestMetric(values, metricDirection ?? "higher-is-better");
  const statusCounts = countStatuses(generations.map((generation) => generation.status));
  return {
    totalGenerations: generations.length,
    generatedGenerations: generations.filter((generation) => generation.targetAgent !== undefined).length,
    executedGenerations: generations.filter((generation) => generation.executionLog.format !== "missing").length,
    evaluatedGenerations: generations.filter((generation) => generation.results !== undefined).length,
    ...(primaryMetric !== undefined ? { primaryMetric } : {}),
    ...(metricDirection !== undefined ? { metricDirection } : {}),
    ...(firstMetricValue !== undefined ? { firstMetricValue } : {}),
    ...(latestMetricValue !== undefined ? { latestMetricValue } : {}),
    ...(best !== undefined ? { bestMetricValue: best.value, bestGeneration: best.generation } : {}),
    ...(firstMetricValue !== undefined && latestMetricValue !== undefined ? { improvementDelta: latestMetricValue - firstMetricValue } : {}),
    statusCounts
  };
}

function siaGateReasons(
  evidence: SiaReferenceRunEvidence,
  thresholds: SiaReferenceGateResult["thresholds"]
): string[] {
  const reasons: string[] = [];
  if (evidence.summary.totalGenerations < thresholds.minGenerations) {
    reasons.push(`generations ${evidence.summary.totalGenerations} is below required ${thresholds.minGenerations}`);
  }
  if (evidence.summary.evaluatedGenerations < thresholds.minEvaluatedGenerations) {
    reasons.push(`evaluated generations ${evidence.summary.evaluatedGenerations} is below required ${thresholds.minEvaluatedGenerations}`);
  }
  if (thresholds.primaryMetric !== undefined) {
    if (evidence.summary.primaryMetric !== thresholds.primaryMetric) {
      reasons.push(`primary metric ${evidence.summary.primaryMetric ?? "missing"} does not match required ${thresholds.primaryMetric}`);
    }
    const bestValue = evidence.summary.bestMetricValue;
    if (bestValue === undefined) {
      reasons.push(`primary metric ${thresholds.primaryMetric} has no numeric values`);
    } else {
      if (thresholds.minPrimaryMetric !== undefined && bestValue < thresholds.minPrimaryMetric) {
        reasons.push(`best ${thresholds.primaryMetric} ${bestValue.toFixed(4)} is below required ${thresholds.minPrimaryMetric.toFixed(4)}`);
      }
      if (thresholds.maxPrimaryMetric !== undefined && bestValue > thresholds.maxPrimaryMetric) {
        reasons.push(`best ${thresholds.primaryMetric} ${bestValue.toFixed(4)} exceeds allowed ${thresholds.maxPrimaryMetric.toFixed(4)}`);
      }
    }
  }
  if (thresholds.requireImprovement) {
    const delta = evidence.summary.improvementDelta;
    if (delta === undefined) {
      reasons.push("improvement delta is missing");
    } else if (thresholds.metricDirection === "lower-is-better" ? delta >= 0 : delta <= 0) {
      reasons.push(`improvement delta ${delta.toFixed(4)} does not improve in ${thresholds.metricDirection ?? "higher-is-better"} direction`);
    }
  }
  return reasons;
}

function choosePrimaryMetric(generations: readonly SiaGenerationEvidence[], requested: string | undefined): string | undefined {
  if (requested !== undefined) {
    return requested;
  }
  const keys = new Set<string>();
  for (const generation of generations) {
    for (const key of Object.keys(generation.results?.metrics ?? {})) {
      keys.add(key);
    }
  }
  const ordered = [...keys].sort();
  const preferred = ["accuracy", "score", "f1", "auc", "mse_norm", "mse", "loss", "error", "latency_ms"];
  return preferred.find((key) => keys.has(key)) ?? ordered[0];
}

function inferMetricDirection(metric: string | undefined): SiaMetricDirection | undefined {
  if (metric === undefined) {
    return undefined;
  }
  const normalized = metric.toLowerCase();
  if (/(loss|error|mse|rmse|mae|latency|runtime|duration|time)/.test(normalized)) {
    return "lower-is-better";
  }
  return "higher-is-better";
}

function bestMetric(
  values: readonly { readonly generation: number; readonly value: number }[],
  direction: SiaMetricDirection
): { readonly generation: number; readonly value: number } | undefined {
  let best: { readonly generation: number; readonly value: number } | undefined;
  for (const item of values) {
    if (best === undefined) {
      best = item;
      continue;
    }
    if (direction === "lower-is-better" ? item.value < best.value : item.value > best.value) {
      best = item;
    }
  }
  return best;
}

async function inspectFile(filePath: string, hash: boolean): Promise<SiaTaskFileInspection> {
  const ref = hash ? await artifactRef(filePath) : undefined;
  if (ref !== undefined) {
    return {
      ...ref,
      present: true
    };
  }
  return {
    path: filePath,
    present: false
  };
}

async function artifactRef(filePath: string): Promise<SiaArtifactRef | undefined> {
  const fileStat = await stat(filePath).catch(() => undefined);
  if (fileStat === undefined || !fileStat.isFile()) {
    return undefined;
  }
  const content = await readFile(filePath);
  return {
    path: filePath,
    sha256: createHash("sha256").update(content).digest("hex"),
    bytes: content.byteLength
  };
}

async function listRelativeFiles(dir: string): Promise<string[]> {
  if (!(await isDirectory(dir))) {
    return [];
  }
  const results: string[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isFile()) {
        results.push(path.relative(dir, absolute));
      }
    }
  }
  await walk(dir);
  return results.sort();
}

async function isDirectory(dir: string): Promise<boolean> {
  return (await stat(dir).catch(() => undefined))?.isDirectory() === true;
}

function taskFindings(
  requiredFiles: Readonly<Record<string, SiaTaskFileInspection>>,
  optionalFiles: Readonly<Record<string, SiaTaskFileInspection>>,
  context: {
    readonly publicFiles: readonly string[];
    readonly privateDataPresent: boolean;
  }
): string[] {
  const findings: string[] = [];
  for (const [key, file] of Object.entries(requiredFiles)) {
    if (!file.present) {
      findings.push(`missing required file ${key}: ${file.path}`);
    }
  }
  if (optionalFiles.evaluatePy?.present !== true) {
    findings.push("missing optional evaluate.py; generation metrics may be unavailable");
  }
  if (optionalFiles.sharedSampleExecution?.present !== true) {
    findings.push("missing optional shared sample_agent_execution.json; external task may rely on bundled SIA shared template");
  }
  if (context.publicFiles.length === 0) {
    findings.push("data/public has no files");
  }
  if (!context.privateDataPresent) {
    findings.push("data/private is missing; held-out evaluation boundary is not proven");
  }
  return findings;
}

function parseJsonObject(content: string, filePath: string): JsonObject {
  const value = JSON.parse(content) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected JSON object in ${filePath}.`);
  }
  return value as JsonObject;
}

function numericScalars(raw: JsonObject): Readonly<Record<string, number>> {
  const entries: Array<[string, number]> = [];
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      entries.push([key, value]);
    }
  }
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
}

async function jsonParseErrors(files: readonly string[]): Promise<string[]> {
  const errors: string[] = [];
  for (const file of files) {
    try {
      JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      errors.push(`${file}: ${errorMessage(error)}`);
    }
  }
  return errors;
}

function countStatuses(values: readonly SiaGenerationStatus[]): Readonly<Record<SiaGenerationStatus, number>> {
  return {
    evaluated: values.filter((value) => value === "evaluated").length,
    executed: values.filter((value) => value === "executed").length,
    generated: values.filter((value) => value === "generated").length,
    incomplete: values.filter((value) => value === "incomplete").length
  };
}

function runIdFromPath(runDir: string): string {
  const basename = path.basename(runDir);
  const match = /^run_(.+)$/.exec(basename);
  return match?.[1] ?? basename;
}

function appendOption(args: string[], flag: string, value: string | undefined): void {
  if (value !== undefined && value.length > 0) {
    args.push(flag, value);
  }
}

function nonEmptyText(value: string | undefined, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

function textList(values: readonly string[], label: string): string[] {
  return values.map((value, index) => nonEmptyText(value, `${label}[${index}]`));
}

function uniqueTextList(values: readonly string[], label: string): string[] {
  return [...new Set(textList(values, label))];
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

function optionalFiniteNumber(value: number | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be finite.`);
  }
  return value;
}

function hashStrings(values: readonly string[]): string {
  const hash = createHash("sha256");
  for (const value of values) {
    hash.update(value);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function compact(value: Record<string, JsonValue | undefined>): JsonObject {
  const result: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) {
      result[key] = item;
    }
  }
  return result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
