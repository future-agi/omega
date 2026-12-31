import {
  createOmegaDelegatedWorkDispatchPlan,
  omegaDelegatedWorkDispatchPlanToJson,
  type JsonObject,
  type OmegaDelegatedWorkDispatchPlan
} from "@omega/core";
import {
  terminalBenchScoreLoopAttemptFeedbackBridgeHint,
  type TerminalBenchScoreLoopPlan,
  type TerminalBenchScoreLoopRepairProofContract,
  type TerminalBenchScoreLoopRepairQueueItem
} from "./score-loop.js";

type TerminalBenchScoreLoopDispatchRepairLane =
  | "controller-runtime"
  | "integrity"
  | "regression"
  | "execution-continuation"
  | "asset-grounding"
  | "artifact-verification"
  | "retry-proof"
  | "task-repair"
  | "proof-repair";

const TERMINAL_BENCH_DISPATCH_PROOF_GRADE_REPAIR_FLAGS = [
  "--safe-integrity",
  "--repair-store",
  "--repair-run-id",
  "--checkpoint-store",
  "--snapshot-store",
  "--capture-patch"
] as const;

const TERMINAL_BENCH_DISPATCH_PROOF_GRADE_HARBOR_PROOF_FLAGS = [
  "--repair-store",
  "--repair-run-id",
  "--check"
] as const;

const DEFAULT_TERMINAL_BENCH_REPAIR_WORKER_IDS = [
  "agent:tbench-repair-a",
  "agent:tbench-repair-b",
  "agent:tbench-repair-c"
] as const;

export interface CreateTerminalBenchScoreLoopDispatchPlanOptions {
  readonly scoreLoopPlan: TerminalBenchScoreLoopPlan;
  readonly workerIds?: readonly string[];
  readonly maxItems?: number;
  readonly planId?: string;
  readonly sessionId?: string;
  readonly createdAt?: string;
  readonly objective?: string;
  readonly evidenceRefs?: readonly string[];
  readonly metadata?: JsonObject;
}

export function createTerminalBenchScoreLoopDispatchPlan(
  options: CreateTerminalBenchScoreLoopDispatchPlanOptions
): OmegaDelegatedWorkDispatchPlan {
  const queue = (options.scoreLoopPlan.repairQueue ?? []).slice(0, maxDispatchItems(options.maxItems));
  if (queue.length === 0) {
    throw new Error("Terminal-Bench score-loop dispatch requires at least one repairQueue item.");
  }
  if (options.scoreLoopPlan.decision.action !== "repair") {
    throw new Error(`Terminal-Bench score-loop dispatch requires score-loop decision action repair; got ${options.scoreLoopPlan.decision.action}.`);
  }
  const workerIds = normalizeWorkerIds(options.workerIds);
  const workerByLane = workerAssignmentByLane(queue, workerIds);
  const scoreLoopRef = `omega://terminal-bench/score-loop/${options.scoreLoopPlan.planId}`;
  const planId = options.planId ?? `tb-score-loop-dispatch-${safeId(options.scoreLoopPlan.planId)}`;
  const sessionId = options.sessionId ?? `dispatch_${safeId(options.scoreLoopPlan.planId)}_repair_queue`;
  const attemptFeedbackBridgeHint = terminalBenchScoreLoopAttemptFeedbackBridgeHint(options.scoreLoopPlan);
  const callerMetadata = dispatchPlanCallerMetadata(options.metadata);
  return createOmegaDelegatedWorkDispatchPlan({
    planId,
    sessionId,
    ...(options.createdAt !== undefined ? { createdAt: options.createdAt } : {}),
    objective: options.objective ?? `Dispatch ${queue.length} Terminal-Bench score-loop repair item${queue.length === 1 ? "" : "s"} for ${options.scoreLoopPlan.planId}.`,
    from: { id: "agent:terminal-bench-score-loop", kind: "agent", name: "Terminal-Bench Score Loop" },
    participants: workerIds.map((workerId) => ({
      endpoint: { id: workerId, kind: endpointKindForWorkerId(workerId), name: workerId },
      role: "worker",
      required: true,
      capabilities: ["terminal-bench-repair", "safe-integrity", "harbor-repair-proof"]
    })),
    workItems: queue.map((item, index) => scoreLoopRepairQueueWorkItem({
      item,
      workerId: workerByLane.get(repairLaneForItem(item)) ?? workerIds[index % workerIds.length]!,
      scoreLoopPlan: options.scoreLoopPlan,
      scoreLoopRef
    })),
    evidenceRefs: uniqueStrings([
      scoreLoopRef,
      ...(options.evidenceRefs ?? [])
    ]),
    metadata: cleanObject({
      source: "terminal-bench-score-loop",
      scoreLoopPlanId: options.scoreLoopPlan.planId,
      scoreLoopFingerprint: options.scoreLoopPlan.fingerprint,
      targetPresetId: options.scoreLoopPlan.target.presetId,
      targetMetric: options.scoreLoopPlan.target.metric,
      scoreLoopDecisionAction: options.scoreLoopPlan.decision.action,
      scoreLoopDecisionBlockers: options.scoreLoopPlan.decision.blockers.length,
      scoreLoopReadyForBroaderRun: options.scoreLoopPlan.decision.readyForBroaderRun,
      scoreLoopReadyForSubmissionDryRun: options.scoreLoopPlan.decision.readyForSubmissionDryRun,
      scoreLoopStrategySource: options.scoreLoopPlan.strategy.source,
      scoreLoopStrategyFindingKinds: [...(options.scoreLoopPlan.strategy.rationale?.findingKinds ?? [])],
      scoreLoopStrategyFindings: options.scoreLoopPlan.strategy.rationale?.findings.length ?? 0,
      scoreLoopStrategyCauseCounts: cleanObject(options.scoreLoopPlan.strategy.rationale?.causeCounts ?? {}) as unknown as JsonObject,
      ...(attemptFeedbackBridgeHint !== undefined
        ? {
            attemptFeedbackBridgeHint,
            attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${attemptFeedbackBridgeHint}`
          }
        : {}),
      repairLanes: repairLanes(queue),
      repairLaneCounts: cleanObject(repairLaneCounts(queue)) as unknown as JsonObject,
      queueItems: queue.length,
      benchmarkPrivate: true,
      instructionsRedacted: true,
      rawTrialInstructionImported: false,
      promotionAllowed: false,
      ...(callerMetadata ?? {})
    })
  });
}

export function terminalBenchScoreLoopDispatchPlanToJson(
  plan: OmegaDelegatedWorkDispatchPlan
): JsonObject {
  return omegaDelegatedWorkDispatchPlanToJson(plan);
}

function dispatchPlanCallerMetadata(metadata: JsonObject | undefined): JsonObject | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const sanitized = cleanObject(metadata) as Record<string, unknown>;
  delete sanitized.attemptFeedbackBridgeHint;
  delete sanitized.attemptFeedbackBridgeHintEnv;
  return Object.keys(sanitized).length > 0 ? sanitized as JsonObject : undefined;
}

function scoreLoopRepairQueueWorkItem(input: {
  readonly item: TerminalBenchScoreLoopRepairQueueItem;
  readonly workerId: string;
  readonly scoreLoopPlan: TerminalBenchScoreLoopPlan;
  readonly scoreLoopRef: string;
}): Parameters<typeof createOmegaDelegatedWorkDispatchPlan>[0]["workItems"][number] {
  const { item, scoreLoopPlan, scoreLoopRef } = input;
  const workItemId = `tb-score-loop-${safeId(scoreLoopPlan.planId)}-${safeId(item.taskId)}`;
  const generatedArtifactStubSignals = (item.generatedArtifactStubSignals ?? []).map(redactGeneratedArtifactStubSignal);
  const bridgeRetryPolicySignals = (item.bridgeRetryPolicySignals ?? []).map(redactBridgeRetryPolicySignal);
  const proofContract = proofContractForDispatchItem(item);
  const retryCapabilities = retryRepairCapabilities(item);
  const repairLane = repairLaneForItem(item);
  const strategyRationale = scoreLoopPlan.strategy.rationale;
  const attemptFeedbackBridgeHint = terminalBenchScoreLoopAttemptFeedbackBridgeHint(scoreLoopPlan);
  return {
    id: workItemId,
    to: { id: input.workerId, kind: endpointKindForWorkerId(input.workerId), name: input.workerId },
    content: scoreLoopRepairQueueWorkerPrompt(item, scoreLoopPlan, proofContract),
    artifactRefs: uniqueStrings([
      scoreLoopRef,
      `omega://terminal-bench/score-loop/${scoreLoopPlan.planId}/repair-queue/${safeId(item.taskId)}`
    ]),
    evidenceRefs: uniqueStrings([
      scoreLoopRef,
      ...safeEvidenceRefs(item.evidenceRefs)
    ]),
    capabilities: uniqueStrings([
      "terminal-bench-repair",
      "safe-integrity",
      "pristine-validation",
      "harbor-repair-proof",
      "proof-contract:harbor-repair-check",
      "zero-integrity-repair",
      `repair-lane:${repairLane}`,
      ...repairLaneCapabilities(repairLane),
      ...(item.issueKinds.includes("bridge-container-setup-failure") ? ["container-setup-repair", "compose-sidecar-repair", "docker-exec-target-repair"] : []),
      ...(item.issueKinds.includes("timeout-recovery") ? ["timeout-recovery-repair", "bridge-watchdog-repair", "bounded-recovery-repair"] : []),
      ...(item.issueKinds.includes("bridge-process-failure") ? ["bridge-process-repair", "controller-runtime-repair"] : []),
      ...retryCapabilities,
      item.workerHint,
      ...item.recommendedStrategyIds.map((strategyId) => `attempt-strategy:${strategyId}`)
    ]),
    metadata: cleanObject({
      source: "terminal-bench-score-loop",
      scoreLoopPlanId: scoreLoopPlan.planId,
      scoreLoopFingerprint: scoreLoopPlan.fingerprint,
      scoreLoopDecisionAction: scoreLoopPlan.decision.action,
      scoreLoopDecisionBlockers: scoreLoopPlan.decision.blockers.length,
      priority: item.priority,
      taskId: item.taskId,
      repairLane,
      trialNames: [...item.trialNames],
      issueKinds: [...item.issueKinds],
      severity: item.severity,
      ...(item.category !== undefined ? { category: item.category } : {}),
      workerHint: item.workerHint,
      reasons: [...item.reasons],
      retryFailClosed: hasRetryRepairIssue(item),
      ...(bridgeRetryPolicySignals.length > 0 ? { bridgeRetryPolicySignals } : {}),
      ...(generatedArtifactStubSignals.length > 0 ? { generatedArtifactStubSignals } : {}),
      recommendedStrategyIds: [...item.recommendedStrategyIds],
      strategySource: scoreLoopPlan.strategy.source,
      strategyFindingKinds: [...(strategyRationale?.findingKinds ?? [])],
      strategyCauseCounts: cleanObject(strategyRationale?.causeCounts ?? {}) as unknown as JsonObject,
      ...(attemptFeedbackBridgeHint !== undefined
        ? {
            attemptFeedbackBridgeHint,
            attemptFeedbackBridgeHintEnv: `OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${attemptFeedbackBridgeHint}`
          }
        : {}),
      strategyRationales: (strategyRationale?.strategyRationales ?? [])
        .filter((rationale) => item.recommendedStrategyIds.includes(rationale.strategyId))
        .map(redactStrategyIdRationale),
      proofContract: cleanObject(proofContract) as unknown as JsonObject,
      ...(item.repairCommandArgs !== undefined ? { repairCommandArgs: item.repairCommandArgs.map(redactBenchmarkPrivateText) } : {}),
      ...(item.harborRepairProofCommandArgs !== undefined ? { harborRepairProofCommandArgs: item.harborRepairProofCommandArgs.map(redactBenchmarkPrivateText) } : {}),
      benchmarkPrivate: true,
      promotionAllowed: false
    })
  };
}

function scoreLoopRepairQueueWorkerPrompt(
  item: TerminalBenchScoreLoopRepairQueueItem,
  scoreLoopPlan: TerminalBenchScoreLoopPlan,
  proofContract: TerminalBenchScoreLoopRepairProofContract
): string {
  const attemptFeedbackBridgeHint = terminalBenchScoreLoopAttemptFeedbackBridgeHint(scoreLoopPlan);
  return [
    `Score-loop repair item #${item.priority}: ${item.taskId}`,
    `Target: ${scoreLoopPlan.target.presetId} ${scoreLoopPlan.target.metric}`,
    `Score-loop decision: ${scoreLoopPlan.decision.action} (${scoreLoopPlan.decision.blockers.length} blocker${scoreLoopPlan.decision.blockers.length === 1 ? "" : "s"})`,
    `Worker hint: ${item.workerHint}`,
    `Repair lane: ${repairLaneForItem(item)}`,
    `Issues: ${item.issueKinds.join(", ")}`,
    `Severity: ${item.severity}`,
    `Recommended strategies: ${item.recommendedStrategyIds.join(", ")}`,
    `Strategy env: OMEGA_TB_ATTEMPT_STRATEGIES=${item.recommendedStrategyIds.join(",")}`,
    attemptFeedbackBridgeHint !== undefined
      ? `Attempt feedback hint env: OMEGA_TB_ATTEMPT_FEEDBACK_HINT=${attemptFeedbackBridgeHint}`
      : undefined,
    scoreLoopPlan.strategy.rationale !== undefined
      ? `Strategy rationale: ${redactBenchmarkPrivateText(scoreLoopPlan.strategy.rationale.summary)}`
      : undefined,
    scoreLoopPlan.strategy.rationale !== undefined
      ? `Strategy rationale map: ${formatStrategyRationales(scoreLoopPlan.strategy.rationale.strategyRationales, item.recommendedStrategyIds)}`
      : undefined,
    item.issueKinds.includes("unfinished-trajectory")
      ? "Unfinished-trajectory repair: do not write another action plan. Execute the next concrete repair or verifier command, then emit proof only after that command completes."
      : undefined,
    item.issueKinds.includes("bridge-container-setup-failure")
      ? "Container setup repair: validate Docker/Compose services, sidecar health checks, main container naming, docker exec targets, and Omega container resolution before changing task files."
      : undefined,
    item.issueKinds.includes("timeout-recovery")
      ? "Timeout recovery repair: preserve OMEGA_TB_TIMEOUT_RECOVERY_MAX_TURNS, OMEGA_TB_TIMEOUT_RECOVERY_ATTEMPT_TIMEOUT_MS, OMEGA_TB_VERIFICATION_RETRY_ATTEMPT_TIMEOUT_MS, and OMEGA_TB_CODE_WORKER_ATTEMPT_TIMEOUT_MS; shorten recovery to inspect -> targeted edit -> bounded verifier -> proof, and do not repeat the full watchdog."
      : undefined,
    item.issueKinds.includes("bridge-process-failure")
      ? "Bridge process/runtime repair: validate Omega bridge startup, credentials, container resolution, native code-worker exit status, adapter environment, and sanitized runner logs before changing task files."
      : undefined,
    item.issueKinds.includes("last-command-failure")
      ? "Last-command failure repair: use the captured terminal stdout/stderr as the primary clue, fix real implementation behavior, and rerun the failed task-shaped command before emitting bridge proof."
      : undefined,
    item.issueKinds.includes("semantic-verifier-failure")
      ? "Semantic verifier failure repair: the task-shaped verifier itself failed or timed out. Fix implementation/runtime behavior, do not treat this as proof formatting, and rerun that verifier before emitting bridge proof."
      : undefined,
    item.issueKinds.includes("asset-grounding-gap")
      ? "Asset-grounding repair: inspect discovered supplied assets, load or exercise them through a task-shaped verifier, and emit proof only after expected asset grounding is matched."
      : undefined,
    (item.generatedArtifactStubSignals ?? []).length > 0
      ? `Generated-artifact stub signals: ${(item.generatedArtifactStubSignals ?? []).map(formatGeneratedArtifactStubSignal).join("; ")}`
      : undefined,
    (item.bridgeRetryPolicySignals ?? []).length > 0
      ? `Bridge retry policy signals: ${(item.bridgeRetryPolicySignals ?? []).map(formatBridgeRetryPolicySignal).join("; ")}`
      : undefined,
    ...retryRepairGuidanceLines(item),
    `Proof contract: ${formatProofContract(proofContract)}`,
    proofContract.commandGaps.length > 0
      ? `Proof command gaps: ${proofContract.commandGaps.map(redactBenchmarkPrivateText).join("; ")}`
      : undefined,
    item.repairCommandArgs !== undefined
      ? `Repair command: ${item.repairCommandArgs.map(redactBenchmarkPrivateText).join(" ")}`
      : item.repairCommand !== undefined
        ? `Repair command: ${redactBenchmarkPrivateText(item.repairCommand)}`
        : undefined,
    item.harborRepairProofCommandArgs !== undefined
      ? `Harbor repair proof command: ${item.harborRepairProofCommandArgs.map(redactBenchmarkPrivateText).join(" ")}`
      : item.harborRepairProofCommand !== undefined
        ? `Harbor repair proof command: ${redactBenchmarkPrivateText(item.harborRepairProofCommand)}`
        : undefined,
    `Lesson: ${redactBenchmarkPrivateText(item.lesson)}`,
    "Anti-leak requirements: keep exact task instructions, solution files, unredacted terminal transcripts, and evaluation-only content out of global memory and out of any response. Preserve verification isolation and use only the provided task id, evidence refs, and commands unless an operator supplies a reviewed task directory.",
    "Completion contract: produce safe-integrity repair evidence, pass pristine final validation, keep zero integrity violations, generate Harbor repair proof with --check, capture the patch, and report the resulting artifact refs."
  ].filter((line): line is string => line !== undefined).join("\n");
}

function maxDispatchItems(value: number | undefined): number {
  if (value === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  if (!Number.isFinite(value) || value < 1) {
    throw new Error("Terminal-Bench score-loop dispatch --max-items must be greater than zero.");
  }
  return Math.floor(value);
}

function workerAssignmentByLane(
  queue: readonly TerminalBenchScoreLoopRepairQueueItem[],
  workerIds: readonly string[]
): ReadonlyMap<TerminalBenchScoreLoopDispatchRepairLane, string> {
  const assignments = new Map<TerminalBenchScoreLoopDispatchRepairLane, string>();
  let nextWorkerIndex = 0;
  for (const item of queue) {
    const lane = repairLaneForItem(item);
    if (assignments.has(lane)) {
      continue;
    }
    assignments.set(lane, workerIds[nextWorkerIndex % workerIds.length]!);
    nextWorkerIndex += 1;
  }
  return assignments;
}

function repairLaneForItem(
  item: TerminalBenchScoreLoopRepairQueueItem
): TerminalBenchScoreLoopDispatchRepairLane {
  if (item.issueKinds.includes("integrity-violation") || item.issueKinds.includes("retry-integrity-blocked")) {
    return "integrity";
  }
  if (item.issueKinds.includes("bridge-container-setup-failure")) {
    return "controller-runtime";
  }
  if (item.issueKinds.includes("timeout-recovery")) {
    return "controller-runtime";
  }
  if (item.issueKinds.includes("bridge-process-failure")) {
    return "controller-runtime";
  }
  if (item.issueKinds.includes("regression")) {
    return "regression";
  }
  if (item.issueKinds.includes("unfinished-trajectory")) {
    return "execution-continuation";
  }
  if (item.issueKinds.includes("last-command-failure")) {
    return "task-repair";
  }
  if (item.issueKinds.includes("semantic-verifier-failure")) {
    return "task-repair";
  }
  if (item.issueKinds.includes("generated-artifact-stub")) {
    return "artifact-verification";
  }
  if (item.issueKinds.includes("asset-grounding-gap")) {
    return "asset-grounding";
  }
  if (item.issueKinds.includes("retry-exhausted") || item.issueKinds.includes("retry-zero-budget")) {
    return "retry-proof";
  }
  if (item.issueKinds.includes("unresolved") || item.issueKinds.includes("recurrent-unresolved")) {
    return "task-repair";
  }
  return "proof-repair";
}

function repairLaneCapabilities(lane: TerminalBenchScoreLoopDispatchRepairLane): readonly string[] {
  if (lane === "controller-runtime") {
    return ["controller-runtime-repair", "bridge-process-repair", "runtime-env-diagnostics", "container-resolution"];
  }
  if (lane === "integrity") {
    return ["integrity-review", "anti-leak-repair", "readonly-asset-repair"];
  }
  if (lane === "regression") {
    return ["regression-repair", "behavior-restore"];
  }
  if (lane === "execution-continuation") {
    return ["continue-execution-repair", "unfinished-trajectory-repair"];
  }
  if (lane === "asset-grounding") {
    return ["asset-grounded-implementation", "asset-verifier", "asset-grounded-verification"];
  }
  if (lane === "artifact-verification") {
    return ["artifact-verification-repair", "asset-grounded-verification"];
  }
  if (lane === "retry-proof") {
    return ["bridge-retry-repair", "proof-retry-repair"];
  }
  if (lane === "task-repair") {
    return ["task-repair", "test-first-repair"];
  }
  return ["proof-repair", "bridge-proof-repair"];
}

function repairLanes(queue: readonly TerminalBenchScoreLoopRepairQueueItem[]): string[] {
  return [...uniqueStrings(queue.map(repairLaneForItem))].sort();
}

function repairLaneCounts(
  queue: readonly TerminalBenchScoreLoopRepairQueueItem[]
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const item of queue) {
    const lane = repairLaneForItem(item);
    counts[lane] = (counts[lane] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
}

function hasRetryRepairIssue(item: TerminalBenchScoreLoopRepairQueueItem): boolean {
  return item.issueKinds.some((issueKind) =>
    issueKind === "retry-exhausted" ||
    issueKind === "retry-integrity-blocked" ||
    issueKind === "retry-zero-budget" ||
    issueKind === "last-command-failure" ||
    issueKind === "semantic-verifier-failure"
  );
}

function retryRepairCapabilities(item: TerminalBenchScoreLoopRepairQueueItem): readonly string[] {
  if (!hasRetryRepairIssue(item)) {
    return [];
  }
  const capabilities = ["bridge-retry-repair"];
  if (item.issueKinds.includes("retry-exhausted")) {
    capabilities.push("bridge-retry:exhausted");
  }
  if (item.issueKinds.includes("retry-integrity-blocked")) {
    capabilities.push("bridge-retry:integrity-blocked");
  }
  if (item.issueKinds.includes("retry-zero-budget")) {
    capabilities.push("bridge-retry:zero-budget");
  }
  if (item.issueKinds.includes("last-command-failure")) {
    capabilities.push("bridge-retry:last-command-failure", "last-command-output-repair");
  }
  if (item.issueKinds.includes("semantic-verifier-failure")) {
    capabilities.push("bridge-retry:semantic-verifier-failure", "semantic-verifier-output-repair");
  }
  return capabilities;
}

function retryRepairGuidanceLines(item: TerminalBenchScoreLoopRepairQueueItem): readonly string[] {
  const lines: string[] = [];
  if (item.issueKinds.includes("retry-integrity-blocked")) {
    lines.push("Bridge retry integrity-blocked repair: first repair anti-leak, read-only asset, and bridge-integrity discipline. Do not increase retry budget or rerun broad pass@5 until integrity is zero.");
  }
  if (item.issueKinds.includes("retry-exhausted")) {
    lines.push("Bridge retry exhausted repair: inspect why bounded proof retries exhausted, fix the verifier/proof path or real task implementation, then rerun the repair command and Harbor proof with --check before broadening.");
  }
  if (item.issueKinds.includes("retry-zero-budget")) {
    lines.push("Bridge retry zero-budget repair: keep retries bounded and auditable, but allocate enough retry turn budget for proof repair before another pass@5 run.");
  }
  if (item.issueKinds.includes("last-command-failure")) {
    lines.push("Bridge retry last-command repair: preserve the captured failure output, repair the implementation path that produced it, rerun that task-shaped command, then produce proof tied to the successful command.");
  }
  if (item.issueKinds.includes("semantic-verifier-failure")) {
    lines.push("Bridge retry semantic-verifier repair: repair the behavior that made the verifier command fail or time out, rerun the task-shaped verifier to completion, then produce proof tied to the successful command.");
  }
  return lines;
}

function formatStrategyRationales(
  rationales: NonNullable<TerminalBenchScoreLoopPlan["strategy"]["rationale"]>["strategyRationales"],
  recommendedStrategyIds: readonly string[]
): string {
  const relevant = rationales.filter((rationale) => recommendedStrategyIds.includes(rationale.strategyId));
  return relevant.length > 0
    ? relevant
      .map((rationale) => `${rationale.strategyId}<-${rationale.findingKinds.length > 0 ? rationale.findingKinds.join("+") : "fallback"}`)
      .join(", ")
    : "none";
}

function normalizeWorkerIds(workerIds: readonly string[] | undefined): readonly string[] {
  const ids = uniqueStrings((workerIds ?? DEFAULT_TERMINAL_BENCH_REPAIR_WORKER_IDS).map((workerId) => workerId.trim()).filter(Boolean));
  if (ids.length === 0) {
    throw new Error("Terminal-Bench score-loop dispatch requires at least one worker id.");
  }
  return ids;
}

function safeId(value: string): string {
  const normalized = value.trim().replace(/[^A-Za-z0-9_.-]+/g, "-");
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === "-") start += 1;
  while (end > start && normalized[end - 1] === "-") end -= 1;
  return normalized.slice(start, end) || "item";
}

function safeEvidenceRefs(values: readonly string[]): readonly string[] {
  return values.filter((value) => value.startsWith("omega://"));
}

function redactBenchmarkPrivateText(value: string): string {
  return value
    .replace(/omega-secret[^\s]*/gi, "[redacted-benchmark-private]")
    .replace(/\bprivate\s+[^\n.;]*instruction\b/gi, "[redacted-private-instruction]")
    .replace(/\bsolution\.(?:sh|py|txt|json|yaml|yml)\b/gi, "[redacted-solution-file]")
    .replace(/raw terminal log/gi, "[redacted-raw-log]");
}

function proofContractForDispatchItem(
  item: TerminalBenchScoreLoopRepairQueueItem
): TerminalBenchScoreLoopRepairProofContract {
  const maybeLegacy = item as TerminalBenchScoreLoopRepairQueueItem & {
    readonly proofContract?: TerminalBenchScoreLoopRepairProofContract;
  };
  if (maybeLegacy.proofContract !== undefined) {
    return maybeLegacy.proofContract;
  }
  const commandGaps = [
    ...(item.repairCommandArgs === undefined
      ? ["repair command not attached"]
      : [
          ...requiredCommandPrefixGaps(item.repairCommandArgs, ["omega", "bench", "repair"], "repair command"),
          ...missingCommandFlagGaps(item.repairCommandArgs, TERMINAL_BENCH_DISPATCH_PROOF_GRADE_REPAIR_FLAGS, "repair command")
        ]),
    ...(item.harborRepairProofCommandArgs === undefined
      ? ["harbor repair proof command not attached"]
      : [
          ...requiredCommandPrefixGaps(item.harborRepairProofCommandArgs, ["omega", "bench", "harbor-repair-proof"], "harbor repair proof command"),
          ...missingCommandFlagGaps(item.harborRepairProofCommandArgs, TERMINAL_BENCH_DISPATCH_PROOF_GRADE_HARBOR_PROOF_FLAGS, "harbor repair proof command")
        ])
  ];
  return cleanObject({
    safeIntegrityRequired: true,
    pristineValidationRequired: true,
    harborRepairProofRequired: true,
    harborRepairProofCheckRequired: true,
    capturePatchRequired: true,
    zeroIntegrityViolationsRequired: true,
    promotionAllowed: false,
    requiredRepairCommandFlags: [...TERMINAL_BENCH_DISPATCH_PROOF_GRADE_REPAIR_FLAGS],
    requiredProofCommandFlags: [...TERMINAL_BENCH_DISPATCH_PROOF_GRADE_HARBOR_PROOF_FLAGS],
    commandGaps: [...uniqueStrings(commandGaps)].sort(),
    satisfied: commandGaps.length === 0
  }) as TerminalBenchScoreLoopRepairProofContract;
}

function requiredCommandPrefixGaps(
  argv: readonly string[],
  requiredPrefix: readonly string[],
  label: string
): readonly string[] {
  return requiredPrefix.every((value, index) => argv[index] === value)
    ? []
    : [`${label} must start with ${requiredPrefix.join(" ")}`];
}

function missingCommandFlagGaps(
  argv: readonly string[],
  requiredFlags: readonly string[],
  label: string
): readonly string[] {
  return requiredFlags
    .filter((flag) => !argv.includes(flag))
    .map((flag) => `${label} missing ${flag}`);
}

function formatProofContract(
  contract: TerminalBenchScoreLoopRepairProofContract
): string {
  return [
    `safeIntegrity=${contract.safeIntegrityRequired ? "required" : "not-required"}`,
    `pristineValidation=${contract.pristineValidationRequired ? "required" : "not-required"}`,
    `harborProofCheck=${contract.harborRepairProofCheckRequired ? "required" : "not-required"}`,
    `capturePatch=${contract.capturePatchRequired ? "required" : "not-required"}`,
    `zeroIntegrityViolations=${contract.zeroIntegrityViolationsRequired ? "required" : "not-required"}`,
    `commandContract=${contract.satisfied ? "satisfied" : "gaps"}`
  ].join(" ");
}

function formatGeneratedArtifactStubSignal(
  signal: NonNullable<TerminalBenchScoreLoopRepairQueueItem["generatedArtifactStubSignals"]>[number]
): string {
  const sha = signal.contentSha256 !== undefined ? ` sha256=${redactBenchmarkPrivateText(signal.contentSha256)}` : "";
  return `path=${redactBenchmarkPrivateText(signal.path)}${sha} reason=${redactBenchmarkPrivateText(signal.reason)}`;
}

function formatBridgeRetryPolicySignal(
  signal: NonNullable<TerminalBenchScoreLoopRepairQueueItem["bridgeRetryPolicySignals"]>[number]
): string {
  return [
    `retries_used=${signal.retriesUsed}`,
    `plans=${signal.planCount}`,
    `exhausted=${String(signal.retryExhausted)}`,
    `integrity_blocked=${String(signal.retryIntegrityBlocked)}`,
    `zero_budget=${String(signal.retryZeroBudgetBlocked)}`,
    signal.maxRetries !== undefined ? `max_retries=${signal.maxRetries}` : undefined,
    signal.retryMaxTurns !== undefined ? `retry_max_turns=${signal.retryMaxTurns}` : undefined,
    signal.retryAttempted !== undefined ? `retry_attempted=${String(signal.retryAttempted)}` : undefined,
    `focus=${formatCountMap(signal.focusCounts)}`,
    `stopped=${formatCountMap(signal.stoppedReasonCounts)}`
  ].filter((part): part is string => part !== undefined).join(" ");
}

function redactGeneratedArtifactStubSignal(
  signal: NonNullable<TerminalBenchScoreLoopRepairQueueItem["generatedArtifactStubSignals"]>[number]
): JsonObject {
  return cleanObject({
    path: redactBenchmarkPrivateText(signal.path),
    ...(signal.contentSha256 !== undefined ? { contentSha256: redactBenchmarkPrivateText(signal.contentSha256) } : {}),
    reason: redactBenchmarkPrivateText(signal.reason)
  });
}

function redactBridgeRetryPolicySignal(
  signal: NonNullable<TerminalBenchScoreLoopRepairQueueItem["bridgeRetryPolicySignals"]>[number]
): JsonObject {
  return cleanObject({
    retriesUsed: signal.retriesUsed,
    planCount: signal.planCount,
    retryExhausted: signal.retryExhausted,
    retryIntegrityBlocked: signal.retryIntegrityBlocked,
    retryZeroBudgetBlocked: signal.retryZeroBudgetBlocked,
    focusCounts: redactCountMap(signal.focusCounts),
    stoppedReasonCounts: redactCountMap(signal.stoppedReasonCounts),
    ...(signal.maxRetries !== undefined ? { maxRetries: signal.maxRetries } : {}),
    ...(signal.retryMaxTurns !== undefined ? { retryMaxTurns: signal.retryMaxTurns } : {}),
    ...(signal.retryAttempted !== undefined ? { retryAttempted: signal.retryAttempted } : {})
  });
}

function redactStrategyIdRationale(
  rationale: NonNullable<TerminalBenchScoreLoopPlan["strategy"]["rationale"]>["strategyRationales"][number]
): JsonObject {
  return cleanObject({
    rank: rationale.rank,
    strategyId: redactBenchmarkPrivateText(rationale.strategyId),
    findingKinds: rationale.findingKinds.map(redactBenchmarkPrivateText),
    evidenceRefs: rationale.evidenceRefs.map(redactBenchmarkPrivateText),
    summary: redactBenchmarkPrivateText(rationale.summary)
  });
}

function formatCountMap(values: Readonly<Record<string, number>>): string {
  const entries = Object.entries(values)
    .map(([key, count]) => [redactBenchmarkPrivateText(key), Math.max(0, Math.floor(count))] as const)
    .filter(([key, count]) => key.length > 0 && count > 0)
    .sort(([left], [right]) => left.localeCompare(right));
  return entries.length > 0
    ? entries.map(([key, count]) => `${key}:${count}`).join(",")
    : "none";
}

function redactCountMap(values: Readonly<Record<string, number>>): JsonObject {
  const output: Record<string, number> = {};
  for (const [key, count] of Object.entries(values)) {
    const redactedKey = redactBenchmarkPrivateText(key);
    if (redactedKey.length === 0) {
      continue;
    }
    output[redactedKey] = (output[redactedKey] ?? 0) + Math.max(0, Math.floor(count));
  }
  return output;
}

function endpointKindForWorkerId(workerId: string): "agent" | "subagent" | "remote_agent" | "human" | "tool" | "system" {
  if (workerId.startsWith("subagent:")) {
    return "subagent";
  }
  if (workerId.startsWith("remote_agent:")) {
    return "remote_agent";
  }
  if (workerId.startsWith("human:")) {
    return "human";
  }
  if (workerId.startsWith("tool:")) {
    return "tool";
  }
  if (workerId.startsWith("system:")) {
    return "system";
  }
  return "agent";
}

function uniqueStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function cleanObject<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
