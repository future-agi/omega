import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { nowIso, type EvalSuiteResult, type JsonObject } from "@omega/core";

export type SelfImprovementMetricDirection = "maximize" | "minimize";
export type SelfImprovementMetricDirectionInput = SelfImprovementMetricDirection | "higher" | "lower";

export type SelfImprovementArtifactKind =
  | "target-agent"
  | "improvement-notes"
  | "execution-log"
  | "results"
  | "public-data"
  | "private-data"
  | "task-artifact";

export interface SelfImprovementArtifactRef {
  readonly kind: SelfImprovementArtifactKind;
  readonly path: string;
  readonly relativePath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly redacted: true;
  readonly chars?: number;
}

export interface SelfImprovementGenerationBudget {
  readonly maxGenerations?: number;
  readonly maxWallClockMs?: number;
}

export interface SelfImprovementModelBudget {
  readonly model?: string;
  readonly maxCalls?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly maxTotalTokens?: number;
}

export interface SelfImprovementBackendBudget {
  readonly backend?: string;
  readonly maxRuns?: number;
  readonly maxWallClockMs?: number;
}

export interface SelfImprovementHardwareBudget {
  readonly accelerator?: string;
  readonly maxCpuHours?: number;
  readonly maxGpuHours?: number;
  readonly maxMemoryGb?: number;
}

export interface SelfImprovementBenchmarkBudget {
  readonly generation?: SelfImprovementGenerationBudget;
  readonly model?: SelfImprovementModelBudget;
  readonly backend?: SelfImprovementBackendBudget;
  readonly hardware?: SelfImprovementHardwareBudget;
  readonly metadata?: JsonObject;
}

export interface SelfImprovementDataBoundaryEvidence {
  readonly taskId?: string;
  readonly taskDir?: string;
  readonly publicDataDir?: string;
  readonly privateDataDir?: string;
  readonly publicDataPresent: boolean;
  readonly privateDataPresent: boolean;
  readonly publicArtifactRefs: readonly SelfImprovementArtifactRef[];
  readonly privateArtifactRefs: readonly SelfImprovementArtifactRef[];
  readonly taskArtifactRefs: readonly SelfImprovementArtifactRef[];
  readonly privateInputsRedacted: true;
  readonly taskContentRedacted: true;
  readonly notes: readonly string[];
}

export interface SelfImprovementMetricEvidence {
  readonly name: string;
  readonly value: number;
  readonly direction: SelfImprovementMetricDirection;
  readonly previousValue?: number;
  readonly directionalDelta?: number;
  readonly improved?: boolean;
}

export interface SelfImprovementResultsEvidence {
  readonly artifact: SelfImprovementArtifactRef;
  readonly metrics: Readonly<Record<string, number>>;
  readonly metricCount: number;
}

export type SelfImprovementExecutionFormat =
  | "missing"
  | "single-file"
  | "directory"
  | "single-file-and-directory";

export interface SelfImprovementExecutionEvidence {
  readonly format: SelfImprovementExecutionFormat;
  readonly artifactRefs: readonly SelfImprovementArtifactRef[];
  readonly jsonFileCount: number;
  readonly recordCount: number;
  readonly trajectoryCount: number;
  readonly parseErrors: readonly SelfImprovementExecutionParseError[];
}

export interface SelfImprovementExecutionParseError {
  readonly path: string;
  readonly message: string;
}

export interface SelfImprovementTaskLearnerUpdateProvenance {
  readonly generation: number;
  readonly kind: "initial-candidate" | "task-learner-update";
  readonly sourceGeneration?: number;
  readonly updateArtifact?: SelfImprovementArtifactRef;
  readonly updatedArtifact: SelfImprovementArtifactRef;
  readonly artifactsRedacted: true;
}

export interface SelfImprovementAntiLeakCheck {
  readonly id: string;
  readonly passed: boolean;
  readonly severity: "info" | "warning" | "error";
  readonly message: string;
  readonly metadata?: JsonObject;
}

export interface SelfImprovementGenerationEvidence {
  readonly generation: number;
  readonly generationDir: string;
  readonly targetAgent: SelfImprovementArtifactRef;
  readonly improvement?: SelfImprovementArtifactRef;
  readonly execution: SelfImprovementExecutionEvidence;
  readonly results?: SelfImprovementResultsEvidence;
  readonly metrics: readonly SelfImprovementMetricEvidence[];
  readonly taskLearnerUpdate: SelfImprovementTaskLearnerUpdateProvenance;
  readonly antiLeakChecks: readonly SelfImprovementAntiLeakCheck[];
}

export interface SelfImprovementBenchmarkRunSummary {
  readonly generationCount: number;
  readonly generations: readonly number[];
  readonly resultGenerationCount: number;
  readonly initialMetrics: Readonly<Record<string, number>>;
  readonly finalMetrics: Readonly<Record<string, number>>;
  readonly bestMetrics: Readonly<Record<string, number>>;
  readonly metricImprovements: Readonly<Record<string, number>>;
  readonly improvedMetricCount: number;
  readonly regressedMetricCount: number;
  readonly unchangedMetricCount: number;
  readonly directionalImprovementRate: number;
  readonly executionArtifactCount: number;
  readonly benchmarkPrivate: true;
}

export interface SelfImprovementBenchmarkRunImportOptions {
  readonly runDir: string;
  readonly taskDir?: string;
  readonly taskId?: string;
  readonly metricDirections?: Readonly<Record<string, SelfImprovementMetricDirectionInput>>;
  readonly budget?: SelfImprovementBenchmarkBudget;
  readonly source?: string;
}

export interface SelfImprovementBenchmarkRunEvidence {
  readonly id: string;
  readonly importedAt: string;
  readonly source: string;
  readonly runDir: string;
  readonly taskDir?: string;
  readonly taskId?: string;
  readonly metricDirections: Readonly<Record<string, SelfImprovementMetricDirection>>;
  readonly budget?: SelfImprovementBenchmarkBudget;
  readonly dataBoundary: SelfImprovementDataBoundaryEvidence;
  readonly summary: SelfImprovementBenchmarkRunSummary;
  readonly generations: readonly SelfImprovementGenerationEvidence[];
  readonly integrity: {
    readonly benchmarkPrivate: true;
    readonly artifactContentsRedacted: true;
    readonly privateInputsRedacted: true;
    readonly taskContentRedacted: true;
    readonly antiLeakChecksPassed: boolean;
    readonly antiLeakChecks: readonly SelfImprovementAntiLeakCheck[];
  };
}

export interface SelfImprovementBenchmarkGateThresholds {
  readonly id?: string;
  readonly name?: string;
  readonly minGenerations?: number;
  readonly maxGenerations?: number;
  readonly requireResults?: boolean;
  readonly requirePrivateBoundary?: boolean;
  readonly requireAntiLeakPassed?: boolean;
  readonly requireNoLeak?: boolean;
  readonly metric?: string;
  readonly minScore?: number;
  readonly maxScore?: number;
  readonly metricTargets?: Readonly<Record<string, number>>;
  readonly minMetricImprovements?: Readonly<Record<string, number>>;
  readonly metadata?: JsonObject;
}

export interface SelfImprovementBenchmarkGateResult {
  readonly evalResult: EvalSuiteResult;
  readonly evidenceId: string;
  readonly passed: boolean;
  readonly reasons: readonly string[];
  readonly thresholds: {
    readonly minGenerations?: number;
    readonly maxGenerations?: number;
    readonly requireResults: boolean;
    readonly requirePrivateBoundary: boolean;
    readonly requireAntiLeakPassed: boolean;
    readonly metric?: string;
    readonly minScore?: number;
    readonly maxScore?: number;
    readonly metricTargets: Readonly<Record<string, number>>;
    readonly minMetricImprovements: Readonly<Record<string, number>>;
  };
}

interface CapturedArtifact {
  readonly ref: SelfImprovementArtifactRef;
  readonly text?: string;
}

interface DataBoundaryImport {
  readonly boundary: SelfImprovementDataBoundaryEvidence;
  readonly sensitiveTexts: readonly string[];
}

interface GenerationDraft {
  readonly generation: number;
  readonly generationDir: string;
  readonly targetAgent: SelfImprovementArtifactRef;
  readonly improvement?: SelfImprovementArtifactRef;
  readonly execution: SelfImprovementExecutionEvidence;
  readonly results?: SelfImprovementResultsEvidence;
  readonly rawMetrics: Readonly<Record<string, number>>;
  readonly artifactTexts: readonly CapturedArtifact[];
}

interface SensitiveLeak {
  readonly artifact: SelfImprovementArtifactRef;
}

export async function importSelfImprovementBenchmarkRunEvidence(
  options: SelfImprovementBenchmarkRunImportOptions
): Promise<SelfImprovementBenchmarkRunEvidence> {
  const runDir = path.resolve(options.runDir);
  const taskDir = options.taskDir !== undefined ? path.resolve(options.taskDir) : undefined;
  const dataBoundary = await importDataBoundary({
    runDir,
    ...(taskDir !== undefined ? { taskDir } : {}),
    ...(options.taskId !== undefined ? { taskId: options.taskId } : {})
  });
  const generationDirs = await listGenerationDirs(runDir);
  if (generationDirs.length === 0) {
    throw new Error(`Self-improvement benchmark run has no gen_N directories: ${runDir}`);
  }

  const generationDrafts = await Promise.all(
    generationDirs.map((generationDir) => importGenerationDraft({ runDir, generationDir }))
  );
  const metricDirections = resolveMetricDirections(generationDrafts, options.metricDirections ?? {});
  const sensitiveNeedles = sensitiveNeedlesFromTexts(dataBoundary.sensitiveTexts);
  const generations = generationDrafts.map((draft, index) => {
    const previousDraft = index > 0 ? generationDrafts[index - 1] : undefined;
    const leaks = findSensitiveLeaks(draft.artifactTexts, sensitiveNeedles);
    return generationEvidenceFromDraft({
      draft,
      ...(previousDraft !== undefined ? { previousGeneration: previousDraft.generation } : {}),
      ...(previousDraft !== undefined ? { previousMetrics: previousDraft.rawMetrics } : {}),
      metricDirections,
      leaks
    });
  });
  const summary = summarizeGenerations(generations, metricDirections);
  const runLeaks = findSensitiveLeaks(
    generationDrafts.flatMap((draft) => draft.artifactTexts),
    sensitiveNeedles
  );
  const antiLeakChecks = createRunAntiLeakChecks(dataBoundary.boundary, runLeaks);
  const antiLeakChecksPassed = antiLeakChecks.every((check) => check.passed);
  const evidenceId = `self_improvement_evidence_${hashStrings([
    runDir,
    options.taskId ?? "",
    JSON.stringify(summary),
    generations.map((generation) => generation.targetAgent.sha256).join("|")
  ]).slice(0, 16)}`;

  return {
    id: evidenceId,
    importedAt: nowIso(),
    source: options.source ?? "self-improvement-benchmark",
    runDir,
    ...(taskDir !== undefined ? { taskDir } : {}),
    ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
    metricDirections,
    ...(options.budget !== undefined ? { budget: options.budget } : {}),
    dataBoundary: dataBoundary.boundary,
    summary,
    generations,
    integrity: {
      benchmarkPrivate: true,
      artifactContentsRedacted: true,
      privateInputsRedacted: true,
      taskContentRedacted: true,
      antiLeakChecksPassed,
      antiLeakChecks
    }
  };
}

export function createSelfImprovementBenchmarkGateResult(
  evidence: SelfImprovementBenchmarkRunEvidence,
  thresholds: SelfImprovementBenchmarkGateThresholds = {}
): SelfImprovementBenchmarkGateResult {
  const normalized = normalizeGateThresholds(thresholds);
  const reasons = selfImprovementGateReasons(evidence, normalized);
  const passed = reasons.length === 0;
  const evalResult: EvalSuiteResult = {
    id: thresholds.id ?? `self-improvement-benchmark-${evidence.id}`,
    name: thresholds.name ?? `Self-improvement benchmark gate: ${evidence.taskId ?? evidence.id}`,
    passed,
    score: evidence.summary.directionalImprovementRate,
    passedCases: passed ? 1 : 0,
    failedCases: passed ? 0 : reasons.length,
    caseResults: [],
    metadata: compactJson({
      ...(thresholds.metadata ?? {}),
      source: "self-improvement-benchmark",
      benchmark: "self-improvement-benchmark",
      benchmarkId: "self-improvement-benchmark",
      evidenceId: evidence.id,
      runDir: evidence.runDir,
      taskDir: evidence.taskDir,
      taskId: evidence.taskId,
      datasetName: evidence.taskId ?? "self-improvement-task",
      runKind: "self-improvement",
      preset: "self-improvement-gate",
      presetScope: "release",
      presetReleaseGateRecommended: true,
      generationCount: evidence.summary.generationCount,
      resultGenerationCount: evidence.summary.resultGenerationCount,
      totalTrials: evidence.summary.generationCount,
      resolvedTrials: evidence.summary.resultGenerationCount,
      unresolvedTrials: Math.max(0, evidence.summary.generationCount - evidence.summary.resultGenerationCount),
      finalMetrics: evidence.summary.finalMetrics,
      metricImprovements: evidence.summary.metricImprovements,
      metricDirections: evidence.metricDirections,
      benchmarkPrivate: evidence.summary.benchmarkPrivate,
      instructionsRedacted: evidence.integrity.taskContentRedacted,
      privateDataPresent: evidence.dataBoundary.privateDataPresent,
      artifactContentsRedacted: evidence.integrity.artifactContentsRedacted,
      privateInputsRedacted: evidence.integrity.privateInputsRedacted,
      taskContentRedacted: evidence.integrity.taskContentRedacted,
      antiLeakChecksPassed: evidence.integrity.antiLeakChecksPassed,
      minGenerations: normalized.minGenerations,
      maxGenerations: normalized.maxGenerations,
      requireResults: normalized.requireResults,
      requirePrivateBoundary: normalized.requirePrivateBoundary,
      requireAntiLeakPassed: normalized.requireAntiLeakPassed,
      metric: normalized.metric,
      minScore: normalized.minScore,
      maxScore: normalized.maxScore,
      metricTargets: normalized.metricTargets,
      minMetricImprovements: normalized.minMetricImprovements,
      failureReasons: reasons
    })
  };

  return {
    evalResult,
    evidenceId: evidence.id,
    passed,
    reasons,
    thresholds: normalized
  };
}

export function summarizeSelfImprovementBenchmarkGateResult(
  result: SelfImprovementBenchmarkGateResult
): JsonObject {
  return compactJson({
    id: result.evalResult.id,
    evalResultId: result.evalResult.id,
    evidenceId: result.evidenceId,
    passed: result.passed,
    score: result.evalResult.score,
    reasons: result.reasons,
    failureReasons: result.reasons,
    thresholds: result.thresholds,
    metric: result.thresholds.metric
  });
}

export function summarizeSelfImprovementBenchmarkRunEvidence(
  evidence: SelfImprovementBenchmarkRunEvidence
): JsonObject {
  return compactJson({
    id: evidence.id,
    source: evidence.source,
    runDir: evidence.runDir,
    taskDir: evidence.taskDir,
    taskId: evidence.taskId,
    importedAt: evidence.importedAt,
    summary: evidence.summary,
    metricDirections: evidence.metricDirections,
    dataBoundary: {
      publicDataPresent: evidence.dataBoundary.publicDataPresent,
      privateDataPresent: evidence.dataBoundary.privateDataPresent,
      publicArtifactCount: evidence.dataBoundary.publicArtifactRefs.length,
      privateArtifactCount: evidence.dataBoundary.privateArtifactRefs.length,
      taskArtifactCount: evidence.dataBoundary.taskArtifactRefs.length,
      privateInputsRedacted: evidence.dataBoundary.privateInputsRedacted,
      taskContentRedacted: evidence.dataBoundary.taskContentRedacted
    },
    integrity: evidence.integrity
  });
}

export function selfImprovementBenchmarkRunEvidenceToJson(
  evidence: SelfImprovementBenchmarkRunEvidence
): JsonObject {
  return JSON.parse(JSON.stringify(evidence)) as JsonObject;
}

export function selfImprovementBenchmarkGateResultToJson(
  result: SelfImprovementBenchmarkGateResult
): JsonObject {
  return JSON.parse(JSON.stringify(result)) as JsonObject;
}

async function importGenerationDraft(input: {
  readonly runDir: string;
  readonly generationDir: GenerationDir;
}): Promise<GenerationDraft> {
  const generationDir = input.generationDir.path;
  const targetAgentPath = path.join(generationDir, "target_agent.py");
  if (!(await fileExists(targetAgentPath))) {
    throw new Error(`Self-improvement generation is missing target_agent.py: ${generationDir}`);
  }

  const targetAgent = await readArtifact(targetAgentPath, input.runDir, "target-agent", true);
  const improvement = await optionalArtifact(
    path.join(generationDir, "improvement.md"),
    input.runDir,
    "improvement-notes",
    true
  );
  const execution = await importExecutionEvidence(generationDir, input.runDir);
  const results = await importResultsEvidence(generationDir, input.runDir);
  const artifactTexts = [
    targetAgent,
    ...(improvement !== undefined ? [improvement] : []),
    ...execution.capturedArtifacts,
    ...(results?.capturedArtifact !== undefined ? [results.capturedArtifact] : [])
  ];

  return {
    generation: input.generationDir.generation,
    generationDir,
    targetAgent: targetAgent.ref,
    ...(improvement !== undefined ? { improvement: improvement.ref } : {}),
    execution: execution.evidence,
    ...(results !== undefined ? { results: results.evidence } : {}),
    rawMetrics: results?.evidence.metrics ?? {},
    artifactTexts
  };
}

function generationEvidenceFromDraft(input: {
  readonly draft: GenerationDraft;
  readonly previousGeneration?: number;
  readonly previousMetrics?: Readonly<Record<string, number>>;
  readonly metricDirections: Readonly<Record<string, SelfImprovementMetricDirection>>;
  readonly leaks: readonly SensitiveLeak[];
}): SelfImprovementGenerationEvidence {
  const metrics = Object.entries(input.draft.rawMetrics).sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => {
    const direction = input.metricDirections[name] ?? "maximize";
    const previousValue = input.previousMetrics?.[name];
    const directionalDelta = previousValue !== undefined ? directionalMetricDelta(previousValue, value, direction) : undefined;
    return {
      name,
      value,
      direction,
      ...(previousValue !== undefined ? { previousValue } : {}),
      ...(directionalDelta !== undefined ? { directionalDelta, improved: directionalDelta > 0 } : {})
    };
  });
  const taskLearnerUpdate: SelfImprovementTaskLearnerUpdateProvenance = {
    generation: input.draft.generation,
    kind: input.previousGeneration === undefined ? "initial-candidate" : "task-learner-update",
    ...(input.previousGeneration !== undefined ? { sourceGeneration: input.previousGeneration } : {}),
    ...(input.draft.improvement !== undefined ? { updateArtifact: input.draft.improvement } : {}),
    updatedArtifact: input.draft.targetAgent,
    artifactsRedacted: true
  };

  return {
    generation: input.draft.generation,
    generationDir: input.draft.generationDir,
    targetAgent: input.draft.targetAgent,
    ...(input.draft.improvement !== undefined ? { improvement: input.draft.improvement } : {}),
    execution: input.draft.execution,
    ...(input.draft.results !== undefined ? { results: input.draft.results } : {}),
    metrics,
    taskLearnerUpdate,
    antiLeakChecks: createGenerationAntiLeakChecks(input.leaks)
  };
}

async function importExecutionEvidence(
  generationDir: string,
  runDir: string
): Promise<{
  readonly evidence: SelfImprovementExecutionEvidence;
  readonly capturedArtifacts: readonly CapturedArtifact[];
}> {
  const singlePath = path.join(generationDir, "agent_execution.json");
  const executionDir = path.join(generationDir, "agent_execution");
  const capturedArtifacts: CapturedArtifact[] = [];
  const parseErrors: SelfImprovementExecutionParseError[] = [];
  let recordCount = 0;
  let trajectoryCount = 0;
  let singlePresent = false;
  let directoryPresent = false;
  let jsonFileCount = 0;

  const single = await optionalArtifact(singlePath, runDir, "execution-log", true);
  if (single !== undefined) {
    singlePresent = true;
    capturedArtifacts.push(single);
    const parsed = parseOptionalJson(single.text, single.ref.path, parseErrors);
    if (parsed !== undefined) {
      jsonFileCount += 1;
      recordCount += jsonRecordCount(parsed);
      trajectoryCount += Math.max(1, jsonTrajectoryCount(parsed));
    }
  }

  if (await directoryExists(executionDir)) {
    directoryPresent = true;
    const executionFiles = await listFilesRecursive(executionDir);
    for (const executionFile of executionFiles) {
      const artifact = await readArtifact(executionFile, runDir, "execution-log", true);
      capturedArtifacts.push(artifact);
      if (executionFile.endsWith(".json")) {
        const parsed = parseOptionalJson(artifact.text, artifact.ref.path, parseErrors);
        jsonFileCount += 1;
        if (parsed !== undefined) {
          recordCount += jsonRecordCount(parsed);
          trajectoryCount += Math.max(1, jsonTrajectoryCount(parsed));
        }
      }
    }
  }

  return {
    evidence: {
      format: executionFormat(singlePresent, directoryPresent),
      artifactRefs: capturedArtifacts.map((artifact) => artifact.ref),
      jsonFileCount,
      recordCount,
      trajectoryCount,
      parseErrors
    },
    capturedArtifacts
  };
}

async function importResultsEvidence(
  generationDir: string,
  runDir: string
): Promise<{
  readonly evidence: SelfImprovementResultsEvidence;
  readonly capturedArtifact: CapturedArtifact;
} | undefined> {
  const results = await optionalArtifact(path.join(generationDir, "results.json"), runDir, "results", true);
  if (results === undefined) {
    return undefined;
  }
  const raw = parseJsonObject(results.text ?? "", results.ref.path);
  const metrics = extractNumericMetrics(raw);
  return {
    evidence: {
      artifact: results.ref,
      metrics,
      metricCount: Object.keys(metrics).length
    },
    capturedArtifact: results
  };
}

async function importDataBoundary(input: {
  readonly runDir: string;
  readonly taskDir?: string;
  readonly taskId?: string;
}): Promise<DataBoundaryImport> {
  if (input.taskDir === undefined) {
    return {
      boundary: {
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        publicDataPresent: false,
        privateDataPresent: false,
        publicArtifactRefs: [],
        privateArtifactRefs: [],
        taskArtifactRefs: [],
        privateInputsRedacted: true,
        taskContentRedacted: true,
        notes: ["No taskDir was provided; public/private data split artifact refs were not imported."]
      },
      sensitiveTexts: []
    };
  }

  const taskDir = input.taskDir;
  const publicDataDir = await firstExistingDirectory([
    path.join(taskDir, "data", "public"),
    path.join(taskDir, "public")
  ]);
  const privateDataDir = await firstExistingDirectory([
    path.join(taskDir, "data", "private"),
    path.join(taskDir, "private")
  ]);
  const publicArtifacts = publicDataDir === undefined
    ? []
    : await readArtifacts(await listFilesRecursive(publicDataDir), taskDir, "public-data", false);
  const privateCaptured = privateDataDir === undefined
    ? []
    : await readArtifacts(await listFilesRecursive(privateDataDir), taskDir, "private-data", true);
  const excludedDirs = [publicDataDir, privateDataDir, input.runDir]
    .filter((item): item is string => item !== undefined)
    .filter((dir) => isPathInside(taskDir, dir) && path.resolve(dir) !== path.resolve(taskDir));
  const taskFiles = (await listFilesRecursive(taskDir)).filter((filePath) => !excludedDirs.some((dir) => isPathInside(dir, filePath)));
  const taskCaptured = await readArtifacts(taskFiles, taskDir, "task-artifact", true);
  const privateArtifactRefs = privateCaptured.map((artifact) => artifact.ref);
  const taskArtifactRefs = taskCaptured.map((artifact) => artifact.ref);

  return {
    boundary: {
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      taskDir,
      ...(publicDataDir !== undefined ? { publicDataDir } : {}),
      ...(privateDataDir !== undefined ? { privateDataDir } : {}),
      publicDataPresent: publicArtifacts.length > 0,
      privateDataPresent: privateArtifactRefs.length > 0,
      publicArtifactRefs: publicArtifacts.map((artifact) => artifact.ref),
      privateArtifactRefs,
      taskArtifactRefs,
      privateInputsRedacted: true,
      taskContentRedacted: true,
      notes: [
        "Task and data files are represented by artifact refs, sizes, and SHA-256 hashes only.",
        "Private data content is not copied into benchmark evidence or gate metadata.",
        "Generation artifacts are scanned for exact private/task content matches before import finalization."
      ]
    },
    sensitiveTexts: [
      ...privateCaptured.map((artifact) => artifact.text).filter(isNonEmptyString),
      ...taskCaptured.map((artifact) => artifact.text).filter(isNonEmptyString)
    ]
  };
}

function summarizeGenerations(
  generations: readonly SelfImprovementGenerationEvidence[],
  metricDirections: Readonly<Record<string, SelfImprovementMetricDirection>>
): SelfImprovementBenchmarkRunSummary {
  const metricSeries = new Map<string, Array<{ readonly generation: number; readonly value: number }>>();
  for (const generation of generations) {
    for (const metric of generation.metrics) {
      const series = metricSeries.get(metric.name) ?? [];
      series.push({ generation: generation.generation, value: metric.value });
      metricSeries.set(metric.name, series);
    }
  }

  const initialMetrics: Record<string, number> = {};
  const finalMetrics: Record<string, number> = {};
  const bestMetrics: Record<string, number> = {};
  const metricImprovements: Record<string, number> = {};
  let improvedMetricCount = 0;
  let regressedMetricCount = 0;
  let unchangedMetricCount = 0;

  for (const [name, series] of Array.from(metricSeries.entries()).sort(([left], [right]) => left.localeCompare(right))) {
    const sorted = [...series].sort((left, right) => left.generation - right.generation);
    const first = sorted.at(0);
    const last = sorted.at(-1);
    if (first === undefined || last === undefined) {
      continue;
    }
    const direction = metricDirections[name] ?? "maximize";
    const best = sorted.map((item) => item.value).reduce((currentBest, value) =>
      isBetterMetricValue(value, currentBest, direction) ? value : currentBest
    );
    const improvement = directionalMetricDelta(first.value, last.value, direction);
    initialMetrics[name] = first.value;
    finalMetrics[name] = last.value;
    bestMetrics[name] = best;
    metricImprovements[name] = improvement;
    if (improvement > 0) {
      improvedMetricCount += 1;
    } else if (improvement < 0) {
      regressedMetricCount += 1;
    } else {
      unchangedMetricCount += 1;
    }
  }

  const comparableMetricCount = improvedMetricCount + regressedMetricCount + unchangedMetricCount;
  return {
    generationCount: generations.length,
    generations: generations.map((generation) => generation.generation),
    resultGenerationCount: generations.filter((generation) => generation.results !== undefined).length,
    initialMetrics,
    finalMetrics,
    bestMetrics,
    metricImprovements,
    improvedMetricCount,
    regressedMetricCount,
    unchangedMetricCount,
    directionalImprovementRate: comparableMetricCount === 0 ? 0 : improvedMetricCount / comparableMetricCount,
    executionArtifactCount: generations.reduce((total, generation) => total + generation.execution.artifactRefs.length, 0),
    benchmarkPrivate: true
  };
}

function resolveMetricDirections(
  generationDrafts: readonly GenerationDraft[],
  requestedDirections: Readonly<Record<string, SelfImprovementMetricDirectionInput>>
): Readonly<Record<string, SelfImprovementMetricDirection>> {
  const metricNames = new Set<string>(Object.keys(requestedDirections));
  for (const draft of generationDrafts) {
    for (const metricName of Object.keys(draft.rawMetrics)) {
      metricNames.add(metricName);
    }
  }
  return Object.fromEntries(
    Array.from(metricNames).sort().map((metricName) => [
      metricName,
      normalizeMetricDirection(requestedDirections[metricName] ?? "maximize", `metricDirections.${metricName}`)
    ])
  );
}

function createGenerationAntiLeakChecks(leaks: readonly SensitiveLeak[]): readonly SelfImprovementAntiLeakCheck[] {
  return [
    {
      id: "generation-artifact-content-redacted",
      passed: true,
      severity: "info",
      message: "Generation artifacts are represented by refs, byte counts, and hashes only."
    },
    {
      id: "generation-private-task-content-not-copied",
      passed: leaks.length === 0,
      severity: leaks.length === 0 ? "info" : "error",
      message: leaks.length === 0
        ? "No exact private/task content match was detected in generation artifacts."
        : "Exact private/task content was detected in generation artifacts.",
      metadata: compactJson({
        affectedArtifactCount: uniqueSorted(leaks.map((leak) => leak.artifact.path)).length,
        affectedArtifacts: uniqueSorted(leaks.map((leak) => leak.artifact.relativePath))
      })
    }
  ];
}

function createRunAntiLeakChecks(
  boundary: SelfImprovementDataBoundaryEvidence,
  leaks: readonly SensitiveLeak[]
): readonly SelfImprovementAntiLeakCheck[] {
  return [
    {
      id: "artifact-contents-redacted",
      passed: true,
      severity: "info",
      message: "Imported generation artifacts are represented without copied source, log, or result contents."
    },
    {
      id: "private-inputs-redacted",
      passed: true,
      severity: "info",
      message: "Private data inputs are represented only by artifact refs, byte counts, and hashes.",
      metadata: compactJson({ privateArtifactCount: boundary.privateArtifactRefs.length })
    },
    {
      id: "task-content-redacted",
      passed: true,
      severity: "info",
      message: "Task files are represented only by artifact refs, byte counts, and hashes.",
      metadata: compactJson({ taskArtifactCount: boundary.taskArtifactRefs.length })
    },
    {
      id: "private-task-content-not-copied",
      passed: leaks.length === 0,
      severity: leaks.length === 0 ? "info" : "error",
      message: leaks.length === 0
        ? "No exact private/task content match was detected in generation artifacts."
        : "Exact private/task content was detected in generation artifacts.",
      metadata: compactJson({
        affectedArtifactCount: uniqueSorted(leaks.map((leak) => leak.artifact.path)).length,
        affectedArtifacts: uniqueSorted(leaks.map((leak) => leak.artifact.relativePath))
      })
    }
  ];
}

function normalizeGateThresholds(
  thresholds: SelfImprovementBenchmarkGateThresholds
): SelfImprovementBenchmarkGateResult["thresholds"] {
  // A score bound is read against `metric` only; without one it would be silently dead and the gate pass.
  if (thresholds.metric === undefined) {
    for (const bound of ["minScore", "maxScore"] as const) {
      if (thresholds[bound] !== undefined) {
        throw new Error(`Self-improvement gate: ${bound} needs a metric to compare against; set metric.`);
      }
    }
  }
  return {
    ...(thresholds.minGenerations !== undefined ? { minGenerations: positiveInteger(thresholds.minGenerations, "minGenerations") } : {}),
    ...(thresholds.maxGenerations !== undefined ? { maxGenerations: positiveInteger(thresholds.maxGenerations, "maxGenerations") } : {}),
    requireResults: thresholds.requireResults === true,
    requirePrivateBoundary: thresholds.requirePrivateBoundary === true,
    requireAntiLeakPassed: thresholds.requireAntiLeakPassed !== false && thresholds.requireNoLeak !== false,
    ...(thresholds.metric !== undefined ? { metric: nonEmptyString(thresholds.metric, "metric") } : {}),
    ...(thresholds.minScore !== undefined ? { minScore: finiteNumber(thresholds.minScore, "minScore") } : {}),
    ...(thresholds.maxScore !== undefined ? { maxScore: finiteNumber(thresholds.maxScore, "maxScore") } : {}),
    metricTargets: thresholds.metricTargets ?? {},
    minMetricImprovements: thresholds.minMetricImprovements ?? {}
  };
}

function selfImprovementGateReasons(
  evidence: SelfImprovementBenchmarkRunEvidence,
  thresholds: SelfImprovementBenchmarkGateResult["thresholds"]
): string[] {
  const reasons: string[] = [];
  if (thresholds.minGenerations !== undefined && evidence.summary.generationCount < thresholds.minGenerations) {
    reasons.push(`generation count ${evidence.summary.generationCount} is below required ${thresholds.minGenerations}`);
  }
  if (thresholds.maxGenerations !== undefined && evidence.summary.generationCount > thresholds.maxGenerations) {
    reasons.push(`generation count ${evidence.summary.generationCount} exceeds allowed ${thresholds.maxGenerations}`);
  }
  if (thresholds.requireResults && evidence.summary.resultGenerationCount === 0) {
    reasons.push("no generation results.json metrics were imported");
  }
  if (thresholds.requirePrivateBoundary && !evidence.dataBoundary.privateDataPresent) {
    reasons.push("private data boundary is missing private artifact refs");
  }
  if (thresholds.requireAntiLeakPassed && !evidence.integrity.antiLeakChecksPassed) {
    reasons.push("anti-leak checks did not all pass");
  }
  if (thresholds.metric !== undefined) {
    const value = evidence.summary.finalMetrics[thresholds.metric];
    if (value === undefined) {
      reasons.push(`metric ${thresholds.metric} is missing from final metrics`);
    } else {
      if (thresholds.minScore !== undefined && value < thresholds.minScore) {
        reasons.push(`metric ${thresholds.metric} final value ${value} is below minimum score ${thresholds.minScore}`);
      }
      if (thresholds.maxScore !== undefined && value > thresholds.maxScore) {
        reasons.push(`metric ${thresholds.metric} final value ${value} is above maximum score ${thresholds.maxScore}`);
      }
    }
  }
  for (const [metricName, target] of Object.entries(thresholds.metricTargets).sort(([left], [right]) => left.localeCompare(right))) {
    const value = evidence.summary.finalMetrics[metricName];
    const direction = evidence.metricDirections[metricName] ?? "maximize";
    if (value === undefined) {
      reasons.push(`metric ${metricName} is missing from final metrics`);
    } else if (direction === "maximize" && value < target) {
      reasons.push(`metric ${metricName} final value ${value} is below target ${target}`);
    } else if (direction === "minimize" && value > target) {
      reasons.push(`metric ${metricName} final value ${value} is above target ${target}`);
    }
  }
  for (const [metricName, minImprovement] of Object.entries(thresholds.minMetricImprovements).sort(([left], [right]) => left.localeCompare(right))) {
    const improvement = evidence.summary.metricImprovements[metricName];
    if (improvement === undefined) {
      reasons.push(`metric ${metricName} is missing from directional improvements`);
    } else if (improvement < minImprovement) {
      reasons.push(`metric ${metricName} directional improvement ${improvement} is below required ${minImprovement}`);
    }
  }
  return reasons;
}

function extractNumericMetrics(raw: JsonObject): Readonly<Record<string, number>> {
  const metrics: Record<string, number> = {};
  const visit = (value: unknown, prefix: string): void => {
    if (typeof value === "number" && Number.isFinite(value) && prefix.length > 0) {
      metrics[prefix] = value;
      return;
    }
    if (!isJsonObject(value)) {
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      const nextPrefix = prefix.length === 0 ? key : `${prefix}.${key}`;
      visit(item, nextPrefix);
    }
  };
  visit(raw, "");
  return Object.fromEntries(Object.entries(metrics).sort(([left], [right]) => left.localeCompare(right)));
}

function parseOptionalJson(
  text: string | undefined,
  filePath: string,
  parseErrors: SelfImprovementExecutionParseError[]
): unknown | undefined {
  if (text === undefined) {
    parseErrors.push({ path: filePath, message: "Execution artifact was not captured as text." });
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    parseErrors.push({ path: filePath, message: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

function parseJsonObject(content: string, filePath: string): JsonObject {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (!isJsonObject(parsed)) {
      throw new Error("expected JSON object");
    }
    return parsed;
  } catch (error) {
    throw new Error(`Failed to parse JSON object at ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function jsonRecordCount(value: unknown): number {
  if (Array.isArray(value)) {
    return value.length;
  }
  if (isJsonObject(value)) {
    const count = value.count;
    if (typeof count === "number" && Number.isFinite(count)) {
      return count;
    }
    const trajectories = value.trajectories;
    if (Array.isArray(trajectories)) {
      return trajectories.length;
    }
    return 1;
  }
  return 0;
}

function jsonTrajectoryCount(value: unknown): number {
  if (isJsonObject(value) && Array.isArray(value.trajectories)) {
    return value.trajectories.length;
  }
  return Array.isArray(value) || isJsonObject(value) ? 1 : 0;
}

async function readArtifacts(
  filePaths: readonly string[],
  rootDir: string,
  kind: SelfImprovementArtifactKind,
  captureText: boolean
): Promise<readonly CapturedArtifact[]> {
  return Promise.all(filePaths.map((filePath) => readArtifact(filePath, rootDir, kind, captureText)));
}

async function optionalArtifact(
  filePath: string,
  rootDir: string,
  kind: SelfImprovementArtifactKind,
  captureText: boolean
): Promise<CapturedArtifact | undefined> {
  if (!(await fileExists(filePath))) {
    return undefined;
  }
  return readArtifact(filePath, rootDir, kind, captureText);
}

async function readArtifact(
  filePath: string,
  rootDir: string,
  kind: SelfImprovementArtifactKind,
  captureText: boolean
): Promise<CapturedArtifact> {
  const buffer = await readFile(filePath);
  const text = captureText && isTextBuffer(buffer) ? buffer.toString("utf8") : undefined;
  return {
    ref: {
      kind,
      path: filePath,
      relativePath: path.relative(rootDir, filePath) || path.basename(filePath),
      sha256: hashBuffer(buffer),
      bytes: buffer.byteLength,
      redacted: true,
      ...(text !== undefined ? { chars: text.length } : {})
    },
    ...(text !== undefined ? { text } : {})
  };
}

interface GenerationDir {
  readonly generation: number;
  readonly path: string;
}

async function listGenerationDirs(runDir: string): Promise<readonly GenerationDir[]> {
  const entries = await readdir(runDir, { withFileTypes: true });
  return entries.flatMap((entry) => {
    if (!entry.isDirectory()) {
      return [];
    }
    const match = /^gen_(\d+)$/.exec(entry.name);
    const generationText = match?.[1];
    if (generationText === undefined) {
      return [];
    }
    return [{ generation: Number(generationText), path: path.join(runDir, entry.name) }];
  }).sort((left, right) => left.generation - right.generation);
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFilesRecursive(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

async function firstExistingDirectory(paths: readonly string[]): Promise<string | undefined> {
  for (const candidate of paths) {
    if (await directoryExists(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

function executionFormat(singlePresent: boolean, directoryPresent: boolean): SelfImprovementExecutionFormat {
  if (singlePresent && directoryPresent) {
    return "single-file-and-directory";
  }
  if (singlePresent) {
    return "single-file";
  }
  if (directoryPresent) {
    return "directory";
  }
  return "missing";
}

function sensitiveNeedlesFromTexts(texts: readonly string[]): readonly string[] {
  const needles = new Set<string>();
  for (const text of texts) {
    const trimmed = text.trim();
    if (trimmed.length >= 16 && trimmed.length <= 4096) {
      needles.add(trimmed);
    }
    for (const line of trimmed.split(/\r?\n/)) {
      const needle = line.trim();
      if (needle.length >= 16 && needle.length <= 1024) {
        needles.add(needle);
      }
    }
  }
  return Array.from(needles).sort();
}

function findSensitiveLeaks(
  artifacts: readonly CapturedArtifact[],
  needles: readonly string[]
): readonly SensitiveLeak[] {
  if (needles.length === 0) {
    return [];
  }
  const leaks: SensitiveLeak[] = [];
  for (const artifact of artifacts) {
    if (artifact.text === undefined) {
      continue;
    }
    if (needles.some((needle) => artifact.text!.includes(needle))) {
      leaks.push({ artifact: artifact.ref });
    }
  }
  return leaks;
}

function directionalMetricDelta(
  previousValue: number,
  value: number,
  direction: SelfImprovementMetricDirection
): number {
  return direction === "maximize" ? value - previousValue : previousValue - value;
}

function isBetterMetricValue(
  value: number,
  currentBest: number,
  direction: SelfImprovementMetricDirection
): boolean {
  return direction === "maximize" ? value > currentBest : value < currentBest;
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

function finiteNumber(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`);
  }
  return value;
}

function nonEmptyString(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return trimmed;
}

function normalizeMetricDirection(value: unknown, label: string): SelfImprovementMetricDirection {
  if (value === "maximize" || value === "higher") {
    return "maximize";
  }
  if (value === "minimize" || value === "lower") {
    return "minimize";
  }
  throw new Error(`${label} must be maximize|minimize or higher|lower.`);
}

function isPathInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative));
}

function isTextBuffer(buffer: Buffer): boolean {
  return buffer.byteLength <= 256 * 1024 && !buffer.includes(0);
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

function uniqueSorted(values: readonly string[]): readonly string[] {
  return Array.from(new Set(values)).sort();
}

function compactJson(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function hashBuffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function hashStrings(values: readonly string[]): string {
  return createHash("sha256").update(values.join("\0")).digest("hex");
}
