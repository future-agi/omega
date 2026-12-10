// organ-activation-proof - classify catalog organs by live runtime evidence.
//
// This component deliberately stays read-only. It does not decide promotion and
// it does not bless solver quality. Its job is narrower: separate "component
// exists" from "runtime logs prove this organ fired on a real task path".

import { fileURLToPath } from "node:url";

export const ORGAN_ACTIVATION_PROOF_PROTOCOL = "omega-organ-activation-proof/v0";

export const CORE_TASK_CELL_RUNTIME_ORGANS = [
  "task-rotation-policy",
  "task-attempt-store",
  "task-cell-capacity",
  "task-cell-context",
  "society-cell-committee",
  "cell-staffing-policy",
  "task-cell-scheduler",
  "task-cell-mesh-protocol",
  "task-cell-role-evidence",
  "task-cell-artifact-policy",
  "member-context-manager",
  "society-cell-genome",
  "verify-by-execution",
  "acceptance-gate",
  "certification-policy",
  "fitness-attribution",
  "honest-scoreboard",
];

export function parseJsonlText(text = "", { limit = Infinity } = {}) {
  const rows = [];
  let invalid = 0;
  const lines = String(text || "").split("\n");
  const start = Number.isFinite(limit) ? Math.max(0, lines.length - Math.max(0, Math.floor(limit))) : 0;
  for (const line of lines.slice(start)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      invalid += 1;
    }
  }
  return { rows, invalid };
}

function latest(rows, predicate) {
  let found = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (predicate(row)) found = row;
  }
  return found;
}

function count(rows, predicate) {
  let total = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (predicate(row)) total += 1;
  }
  return total;
}

function iso(row) {
  return row && row.ts ? String(row.ts) : "";
}

function taskKey(row) {
  const benchmark = row && row.benchmark != null ? String(row.benchmark) : "";
  const task = row && row.task != null ? String(row.task) : "";
  return benchmark && task ? benchmark + ":" + task : benchmark || task || "";
}

function sample(value, max = 180) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length <= max ? text : text.slice(0, max - 3) + "...";
}

function add(proofs, organId, signal, evidence, row = null) {
  if (!organId || !signal) return;
  const prior = proofs.get(organId);
  const entry = {
    organId,
    status: "RUNTIME_ACTIVE",
    signal,
    evidence: sample(evidence),
    ts: iso(row),
    taskKey: taskKey(row),
    count: prior ? prior.count + 1 : 1,
  };
  if (!prior || String(entry.ts || "") >= String(prior.ts || "")) {
    proofs.set(organId, entry);
  } else {
    prior.count += 1;
  }
}

function meshMessages(meshDoc) {
  return Array.isArray(meshDoc && meshDoc.messages) ? meshDoc.messages : [];
}

function forgedToolCount(forgedTools) {
  if (Array.isArray(forgedTools)) return forgedTools.length;
  if (forgedTools && Array.isArray(forgedTools.tools)) return forgedTools.tools.length;
  return 0;
}

function specialistCount(specialists) {
  return Array.isArray(specialists) ? specialists.length : 0;
}

function latestSpecialist(specialists) {
  if (!Array.isArray(specialists) || !specialists.length) return null;
  return specialists
    .slice()
    .sort((a, b) => String(a && a.ts || "").localeCompare(String(b && b.ts || "")))
    .at(-1);
}

function sourceStructuralChecks(row) {
  return Array.isArray(row?.evidence?.structural?.checks) ? row.evidence.structural.checks : [];
}

function fitnessCanaryTaskKey(row) {
  const tasks = [
    ...(Array.isArray(row?.attemptedTasks) ? row.attemptedTasks : []),
    ...(Array.isArray(row?.championAttemptedTasks) ? row.championAttemptedTasks : []),
  ].filter(Boolean);
  return String(tasks[0] || "");
}

function fitnessCanaryProofRow(row) {
  const key = fitnessCanaryTaskKey(row);
  const [benchmark, ...taskParts] = key.split(":");
  return {
    ...row,
    ts: row?.finishedAt || row?.startedAt || row?.ts || "",
    benchmark: row?.benchmark || benchmark || "",
    task: taskParts.join(":"),
  };
}

function latestWitnessComponent(auditRows, componentPrefix) {
  let found = null;
  for (const row of Array.isArray(auditRows) ? auditRows : []) {
    if (!row || row.kind !== "witness" || !Array.isArray(row.report)) continue;
    for (const item of row.report) {
      if (String(item && item.component || "").startsWith(componentPrefix)) {
        found = { row, item };
      }
    }
  }
  if (!found) return null;
  const evidence = String(found.item?.evidence || "");
  return found.item?.wired === true &&
    found.item?.working === true &&
    evidence.trim().length > 0 &&
    !/STORE ABSENT|\bORPHAN\b|\bDEAD\b/i.test(evidence)
    ? found
    : null;
}

function witnessedForgedToolCount(witness) {
  const match = String(witness?.item?.evidence || "").match(/(?:^|[,;\s])tools=(\d+)\b/);
  return match ? Number(match[1]) : 0;
}

function validTaskLifecycleOrganEffect(row) {
  return row &&
    row.kind === "task-lifecycle-organ-effect" &&
    row.protocol === "omega-task-lifecycle-organ-adapters/v0" &&
    row.lifecycleVersion === "omega-task-lifecycle/v1" &&
    row.mode === "observe" &&
    row.effectOutcome === "evidence" &&
    CORE_TASK_CELL_RUNTIME_ORGANS.includes(String(row.organId || "")) &&
    typeof row.runId === "string" && row.runId.length > 0 &&
    typeof row.treeId === "string" && row.treeId.length > 0 &&
    typeof row.nodeId === "string" && row.nodeId.length > 0 &&
    typeof row.evidence === "string" && row.evidence.trim().length > 0 &&
    Number(row.factCount) > 0 &&
    Array.isArray(row.facts) && row.facts.length > 0 &&
    row.facts.every((fact) =>
      fact &&
      typeof fact.evidence === "string" && fact.evidence.trim().length > 0 &&
      typeof fact.outcome === "string" && fact.outcome.length > 0
    );
}

function taskLifecycleOrganSignal(organId) {
  if (organId === "task-cell-scheduler") {
    return "audit:task-lifecycle-organ-effect:cell-committee-scheduler";
  }
  if (organId === "task-cell-role-evidence") {
    return "audit:task-lifecycle-organ-effect:role-evidence";
  }
  return "audit:task-lifecycle-organ-effect:" + organId;
}

export function proveOrganActivations({
  auditRows = [],
  ledgerRows = [],
  contextRows = [],
  mutationRows = [],
  mutationActuationRows = [],
  sourceEditPatternRows = [],
  sourceLineageRows = [],
  promotionDecisionRows = [],
  fitnessCanaryRows = [],
  matrixState = null,
  meshDoc = null,
  forgedTools = [],
  specialists = [],
} = {}) {
  const proofs = new Map();

  const latestKind = (kind) => latest(auditRows, (row) => row && row.kind === kind);
  const hasKind = (kind) => Boolean(latestKind(kind));
  const ledgerOracle = latest(ledgerRows, (row) => row && ["pass", "fail", "skip"].includes(String(row.oracle || "")));
  const freshOracle = latest(ledgerRows, (row) =>
    row && row.fresh === true && row.recalled === false && ["pass", "fail"].includes(String(row.oracle || ""))
  );
  const committee = latest(auditRows, (row) => row && row.kind === "cell-committee-staffed" && Array.isArray(row.roles));
  const heavyCommittee = latest(auditRows, (row) =>
    row &&
    row.kind === "cell-committee-staffed" &&
    Array.isArray(row.schedule?.slices) &&
    row.schedule.slices.some((slice) => Number(slice.wallMs) >= 900000)
  );
  const meshIntent = latestKind("cell-mesh-intent");
  const meshOutcome = latestKind("cell-mesh-outcome");
  const roleEvidenceAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "cell-role-evidence" &&
    row.artifactQueued === true &&
    Number(row.delivered) > 0 &&
    /\[role-evidence\]/.test(String(row.content || ""))
  );
  const roleEvidence = meshMessages(meshDoc).find((msg) => /\[role-evidence\]/.test(String(msg && msg.content || "")));
  const context = latest(contextRows, (row) => row && row.kind === "context_assembled");
  const omegaDesignContext = latest(auditRows, (row) =>
    row &&
    row.kind === "omega-design-context" &&
    row.enabled === true &&
    Number(row.chars) > 0 &&
    Number(row.windowMaxTokens) > 0
  );
  const recalledContext = latest(contextRows, (row) => row && row.kind === "context_assembled" && (Number(row.recalled) > 0 || row.engaged === true));
  const memoryTransferFilterRow = latest(contextRows, (row) =>
    row &&
    row.kind === "memory_transfer_filter" &&
    row.protocol === "omega-memory-transfer-filter/v0" &&
    Number(row.candidates) > 0 &&
    (Number(row.filtered) > 0 || Number(row.admitted) > 0 || Number(row.returned) > 0)
  );
  const lineageMemoryRow = latest(auditRows, (row) =>
    row &&
    row.kind === "lineage-memory" &&
    row.protocol === "omega-lineage-memory/v0" &&
    row.enabled === true &&
    row.brainDirMatches === true &&
    row.agentId &&
    Array.isArray(row.readChain) &&
    row.readChain.length > 0 &&
    /^lin:[^:]+:/.test(String(row.routeKey || ""))
  );
  const memoryWitness = latestWitnessComponent(auditRows, "store:memory.jsonl");
  const forgedWitness = latestWitnessComponent(auditRows, "counters:forged-org-tools.json");
  const liveForgedToolCount = Math.max(forgedToolCount(forgedTools), witnessedForgedToolCount(forgedWitness));
  const lineageWitness = latestWitnessComponent(auditRows, "ledger:lineage-ledger-");
  const dagWitness = latestWitnessComponent(auditRows, "ledger:lineage-dag-");
  const toolUseRow = latest(auditRows, (row) =>
    row &&
    row.kind === "matrix-actuation-finalizer" &&
    [...(row.priorToolNames || []), ...(row.toolNames || [])].length
  );
  const pythonToolUseRow = latest(auditRows, (row) =>
    row &&
    row.kind === "matrix-actuation-finalizer" &&
    [...(row.priorToolNames || []), ...(row.toolNames || [])].some((name) => String(name) === "run_python")
  );
  const delegateFinalizer = latest(auditRows, (row) =>
    row && (row.kind === "delegate-artifact-finalizer" || row.kind === "delegate-artifact-finalizer-error")
  );
  const cellArtifactGate = latest(auditRows, (row) =>
    row &&
    row.kind === "cell-artifact-gate" &&
    row.decision &&
    row.decision.protocol === "omega-task-cell-artifact-policy/v0"
  );
  const delegateSoftFinalize = latest(auditRows, (row) =>
    row &&
    row.kind === "delegate-soft-finalize" &&
    row.outcome &&
    row.outcome.protocol === "omega-delegate-soft-finalize/v0"
  );
  const candidateArtifactRepair = latest(auditRows, (row) =>
    row &&
    row.kind === "candidate-artifact-repair" &&
    row.protocol === "omega-candidate-artifact-repair/v0"
  );
  const candidateOracleReadiness = latest(auditRows, (row) =>
    row &&
    row.kind === "candidate-oracle-readiness" &&
    row.protocol === "omega-candidate-oracle-readiness/v0"
  );
  const candidatePatchNonvacuityRow = latest(auditRows, (row) =>
    row &&
    row.kind === "candidate-admission-rejected" &&
    (
      row.qualityStatus?.nonvacuity?.ok === false ||
      /nonvacuity failed|dummy\/comment-only|behavioral no-op/i.test(String(row.reason || ""))
    )
  );
  const sweToolBackedArtifactRow = latest(auditRows, (row) =>
    row &&
    (
      row.kind === "swe-tool-backed-artifact-finalizer" ||
      row.kind === "swe-tool-backed-artifact-progress"
    ) &&
    row.protocol === "omega-swe-tool-backed-artifact/v0"
  );
  const sweToolBackedRepairRow = latest(auditRows, (row) =>
    row &&
    (
      row.kind === "swe-tool-backed-repair" ||
      row.kind === "swe-tool-backed-repair-progress" ||
      (row.kind === "candidate-artifact-repair" && row.method === "swe-tool-backed-repair")
    )
  );
  const sweProducerProofDemotionRow = latest(auditRows, (row) =>
    row &&
    row.kind === "swe-producer-proof-demotion"
  );
  const tb2WorkContainerQuality = latest(auditRows, (row) =>
    row &&
    row.kind === "tb2-work-container-quality" &&
    row.protocol === "omega-tb2-work-container-quality/v0"
  );
  const oracleBoundary = latest(auditRows, (row) =>
    row &&
    row.kind === "oracle-boundary" &&
    row.protocol === "omega-oracle-boundary/v0" &&
    ["start", "finish", "late-finish", "timeout", "error"].includes(String(row.phase || ""))
  );
  const producerProofObligation = latest(auditRows, (row) =>
    row &&
    row.kind === "producer-proof-obligation" &&
    (row.decision?.protocol === "omega-producer-proof-obligation/v0" || row.phase === "result")
  );
  const producerProofDelegateDiscipline = latest(auditRows, (row) =>
    row &&
    row.kind === "producer-proof-delegate-discipline" &&
    row.protocol === "omega-producer-proof-delegate-discipline/v0"
  );
  const producerSmokeProofRow = latest(auditRows, (row) =>
    row &&
    row.kind === "producer-smoke-proof" &&
    row.protocol === "omega-producer-smoke-proof/v0" &&
    row.ok === true &&
    row.queued === true
  );
  const artifactProgressGuardRow = latest(auditRows, (row) =>
    row &&
    row.kind === "artifact-progress-guard" &&
    row.signal &&
    row.signal.evidence &&
    row.signal.evidence.protocol === "omega-artifact-progress-guard/v0" &&
    row.signal.evidence.action === "halt-for-artifact-synthesis"
  );
  const specialistDecision = latest(auditRows, (row) =>
    row &&
    row.kind === "request-specialist-decision" &&
    row.ok === true &&
    (row.decision === "spawn" || row.decision === "reuse") &&
    row.specialist
  );
  const specialistGap = latest(auditRows, (row) =>
    row &&
    row.kind === "cell-specialist-gap" &&
    row.plan &&
    row.plan.needsSpecialist === true
  );
  const archivedSpecialistGap = latest(auditRows, (row) =>
    row &&
    row.kind === "cell-committee-staffed" &&
    row.specialistGap &&
    row.specialistGap.archivedCovered === true &&
    row.specialistGap.capability
  );
  const reasoningFrontier = latest(auditRows, (row) =>
    row &&
    row.kind === "reasoning-frontier" &&
    row.control &&
    row.control.action &&
    (Array.isArray(row.selfQuestions) && row.selfQuestions.length > 0) &&
    (Array.isArray(row.checks) && row.checks.length > 0)
  );
  const pressurePolicyRow = latest(auditRows, (row) =>
    row &&
    row.kind === "pressure-policy" &&
    row.policy &&
    row.policy.regimeSwitch &&
    row.assessment &&
    row.assessment.quadrant
  );
  const evolutionDriveRow = latest(auditRows, (row) =>
    row &&
    row.kind === "evolution-drives" &&
    row.selectedDrive &&
    row.driveAction &&
    row.downstreamAction
  );
  const organActivationProofRow = latest(auditRows, (row) =>
    row &&
    row.kind === "organ-activation-proof" &&
    row.protocol === ORGAN_ACTIVATION_PROOF_PROTOCOL &&
    Number(row.activeCount) > 0 &&
    Number(row.inactiveCount) >= 0
  );
  const runtimePathsRow = latest(auditRows, (row) =>
    row &&
    row.kind === "runtime-paths" &&
    row.protocol === "omega-runtime-paths/v0" &&
    row.coreDist &&
    row.matched === true
  );
  const taskFreshnessRow = latest(auditRows, (row) =>
    row &&
    row.kind === "task-freshness" &&
    row.protocol === "omega-task-freshness/v0" &&
    row.currentTaskKey &&
    (row.fresh === true || row.stale === true || row.rotatedSincePrevious === true)
  );
  const independentVerifyRow = latest(auditRows, (row) =>
    row &&
    row.kind === "independent-verify" &&
    row.protocol === "omega-independent-verify/v1" &&
    row.roleId &&
    row.verdict &&
    row.independenceScore != null
  );
  const adversarialRefutationRow = latest(auditRows, (row) =>
    row &&
    row.kind === "adversarial-refutation" &&
    row.protocol === "omega-adversarial-refutation/v1" &&
    row.roleId &&
    row.refuted !== undefined &&
    (row.reason || row.counterexampleAttempted === true || row.executed === true)
  );
  const triangulateRow = latest(auditRows, (row) =>
    row &&
    row.kind === "triangulate" &&
    row.protocol === "omega-triangulate/v1" &&
    Array.isArray(row.transcript) &&
    row.transcript.length > 0 &&
    row.independenceScore != null
  );
  const triangulationRuntimePolicyRow = latest(auditRows, (row) =>
    row &&
    row.kind === "triangulation-runtime-policy" &&
    row.protocol === "omega-triangulation-runtime-policy/v0" &&
    Number(row.agentMs) > 0 &&
    Number(row.maxTurns) > 0 &&
    Number(row.refuterMs) > 0
  );
  const verifierFabricRow = latest(auditRows, (row) =>
    row &&
    row.kind === "verifier-fabric" &&
    row.protocol === "omega-verifier-fabric/v0" &&
    Array.isArray(row.stations) &&
    row.stations.length > 0 &&
    Number(row.stationCount) >= row.stations.length &&
    (Array.isArray(row.passedStations) || Array.isArray(row.failedStations) || Array.isArray(row.skippedStations))
  );
  const populationSelectionAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "population-selection" &&
    row.protocol === "omega-population-selection/v0" &&
    row.promote === true &&
    Number(row.pairedTasks) > 0 &&
    Array.isArray(row.newSolves) &&
    row.newSolves.length > 0 &&
    Array.isArray(row.regressions) &&
    row.regressions.length === 0
  );
  const toolCompoundingAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "tool-compounding" &&
    row.protocol === "omega-tool-compounding/v0" &&
    Array.isArray(row.keptNames) &&
    row.keptNames.length > 0 &&
    Number(row.compoundable) > 0
  );
  const toolForgeExposureAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "tool-forge-exposure-policy" &&
    row.protocol === "omega-tool-forge-exposure-policy/v0" &&
    Array.isArray(row.directToolNames) &&
    row.directToolNames.includes("forge_tool") &&
    row.directToolNames.includes("improve_tool") &&
    row.directToolNames.includes("search_tools") &&
    row.directToolNames.includes("use_tool") &&
    Array.isArray(row.searchableToolNames)
  );
  const toolContextSuitabilityAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "tool-context-suitability" &&
    row.protocol === "omega-tool-context-suitability/v0" &&
    Number(row.checkedCount) >= 0 &&
    Array.isArray(row.rejectedNames)
  );
  const toolUsePressureAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "tool-use-pressure" &&
    row.protocol === "omega-tool-use-pressure/v0" &&
    row.active !== undefined &&
    row.severity
  );
  const toolForgePreflightAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "tool-forge-preflight" &&
    row.protocol === "omega-tool-forge-preflight/v0" &&
    row.active !== undefined &&
    row.requiredTool === "search_tools"
  );
  const safeModifyAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "safe-modify" &&
    row.protocol === "omega-safe-modify/v0" &&
    row.committed === true &&
    row.rollbackOk === true &&
    row.withheldUnverified === true
  );
  const repairOrganAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "repair-organ" &&
    row.protocol === "omega-repair-organ/v0" &&
    row.verified === true &&
    row.fixed === true &&
    Number(row.delta) > 0
  );
  const pruneOrganAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "prune-organ" &&
    row.protocol === "omega-prune-organ/v0" &&
    row.pruned === true &&
    row.noRegression === true &&
    row.restoredLoadBearing === true
  );
  const societyMutationEvaluatorAudit = latest(auditRows, (row) =>
    row &&
    row.kind === "society-mutation-evaluator" &&
    row.protocol === "omega-society-mutation-evaluator/v0" &&
    row.coverageOk === true &&
    row.smokeOk === true &&
    row.noRegression === true &&
    Number(row.childScore) >= Number(row.parentScore)
  );
  const sourceCanaryDecision = latest(promotionDecisionRows, (row) =>
    row &&
    row.kind === "source-promotion" &&
    row.evidence &&
    row.evidence.canary &&
    row.evidence.canary.protocol === "omega-rsi-source-canary/v0" &&
    (row.evidence.canary.startedAt || row.evidence.canary.skipped === true || row.evidence.canary.ok !== undefined)
  );
  const fitnessCanaryMonitorVerdict = latest(fitnessCanaryRows, (row) =>
    row &&
    row.protocol === "omega-rsi-fitness-canary/v0" &&
    (
      row.run?.monitor?.protocol === "omega-canary-ledger-monitor/v0" ||
      row.championRun?.monitor?.protocol === "omega-canary-ledger-monitor/v0"
    ) &&
    (
      row.run?.monitor?.reason === "ledger-sample-complete" ||
      row.championRun?.monitor?.reason === "ledger-sample-complete"
    )
  );
  const sourceSideEffectDecision = latest(promotionDecisionRows, (row) =>
    row &&
    row.kind === "source-promotion" &&
    sourceStructuralChecks(row).some((check) => check && check.kind === "source-side-effect-policy")
  );
  const sourceQualityDecision = latest(promotionDecisionRows, (row) =>
    row &&
    row.kind === "source-promotion" &&
    sourceStructuralChecks(row).some((check) => check && check.kind === "source-quality-policy")
  );
  const sourceLivePromotion = latest(promotionDecisionRows, (row) =>
    row &&
    row.kind === "source-promotion" &&
    row.gateOk === true &&
    row.active === true &&
    row.evidence &&
    row.evidence.sourceLiveAdvance &&
    row.evidence.sourceLiveAdvance.ok === true
  );
  const genomeReseedPromotion = latest(promotionDecisionRows, (row) =>
    row &&
    row.kind === "source-promotion" &&
    row.active === true &&
    row.evidence &&
    row.evidence.populationReseed &&
    row.evidence.populationReseed.ok === true &&
    Number(row.evidence.populationReseed.agentCount) > 0
  );
  const sourceLineageCandidate = latest(sourceLineageRows, (row) =>
    row &&
    row.protocol === "omega-rsi-source-proposal/v0" &&
    (row.decision === "candidate-ready" || row.decision === "amendment-ready") &&
    row.applyOk === true &&
    row.syntaxOk === true &&
    row.commitOk === true &&
    row.childCommit
  );
  const sourceFallbackState = matrixState &&
    matrixState.lastSourceFallbackOk === true &&
    matrixState.lastSourceFallbackTarget &&
    matrixState.lastSourceFallbackTarget.protocol === "omega-source-regression-fallback/v0"
    ? {
        ts: matrixState.lastSourceFallbackAt || matrixState.updatedAt || "",
        kind: "source-regression-fallback",
        target: matrixState.lastSourceFallbackTarget,
        reason: matrixState.lastSourceFallbackReason || "",
      }
    : null;

  if (hasKind("role-emergence-roster")) {
    const row = latestKind("role-emergence-roster");
    add(proofs, "role-emergence", "audit:role-emergence-roster", "roster roles=" + (row.roster || []).length, row);
    if (Array.isArray(row.specialistRoleIds) && row.specialistRoleIds.length) {
      add(proofs, "spawn-specialist", "audit:role-emergence-roster.specialistRoleIds", "specialists=" + row.specialistRoleIds.join("|"), row);
    }
  }
  if (specialistDecision) {
    add(proofs, "spawn-specialist", "audit:request-specialist-decision", "decision=" + specialistDecision.decision + " specialist=" + specialistDecision.specialist, specialistDecision);
  } else if (specialistCount(specialists)) {
    const latestArchived = latestSpecialist(specialists);
    const row = {
      ts: latestArchived && latestArchived.ts || "",
      benchmark: latestArchived && latestArchived.createdFor || "",
      task: latestArchived && latestArchived.cell || "",
    };
    add(proofs, "spawn-specialist", "archive:specialists.json", "specialists=" + specialistCount(specialists), row);
  }
  if (specialistGap) {
    add(proofs, "specialist-gap-policy", "audit:cell-specialist-gap", "capability=" + sample(specialistGap.plan.capability, 120) + " ok=" + !!(specialistGap.result && specialistGap.result.ok), specialistGap);
  }
  if (archivedSpecialistGap) {
    add(proofs, "specialist-gap-policy", "audit:cell-committee-staffed.specialistGap", "archivedCovered=true capability=" + sample(archivedSpecialistGap.specialistGap.capability, 120), archivedSpecialistGap);
  }
  if (reasoningFrontier) {
    add(
      proofs,
      "reasoning-frontier",
      "audit:reasoning-frontier",
      "control=" + reasoningFrontier.control.action + " questions=" + reasoningFrontier.selfQuestions.length + " checks=" + reasoningFrontier.checks.length,
      reasoningFrontier,
    );
  }
  if (pressurePolicyRow) {
    add(
      proofs,
      "pressure-policy",
      "audit:pressure-policy",
      "regime=" + pressurePolicyRow.policy.regimeSwitch + " quadrant=" + pressurePolicyRow.assessment.quadrant + " injected=" + !!pressurePolicyRow.injected,
      pressurePolicyRow,
    );
  }
  if (evolutionDriveRow) {
    add(
      proofs,
      "evolution-drives",
      "audit:evolution-drives",
      "drive=" + evolutionDriveRow.selectedDrive + " action=" + evolutionDriveRow.driveAction + " downstream=" + evolutionDriveRow.downstreamAction,
      evolutionDriveRow,
    );
  }
  if (organActivationProofRow) {
    add(
      proofs,
      "organ-activation-proof",
      "audit:organ-activation-proof",
      "active=" + organActivationProofRow.activeCount + " inactive=" + organActivationProofRow.inactiveCount + " core=" + organActivationProofRow.coreActive + "/" + organActivationProofRow.coreTotal,
      organActivationProofRow,
    );
  }
  if (runtimePathsRow) {
    add(
      proofs,
      "runtime-paths",
      "audit:runtime-paths",
      "source=" + runtimePathsRow.source + " matched=" + !!runtimePathsRow.matched + " coreDist=" + sample(runtimePathsRow.coreDist, 100),
      runtimePathsRow,
    );
  }
  if (taskFreshnessRow) {
    add(
      proofs,
      "task-freshness",
      "audit:task-freshness",
      "current=" + taskFreshnessRow.currentTaskKey + " previous=" + (taskFreshnessRow.previousTaskKey || "") + " stale=" + !!taskFreshnessRow.stale + " rotated=" + !!taskFreshnessRow.rotatedSincePrevious,
      taskFreshnessRow,
    );
  }
  if (independentVerifyRow) {
    add(
      proofs,
      "independent-verify",
      "audit:independent-verify",
      "role=" + independentVerifyRow.roleId + " verdict=" + independentVerifyRow.verdict + " independence=" + independentVerifyRow.independenceScore,
      independentVerifyRow,
    );
  }
  if (adversarialRefutationRow) {
    add(
      proofs,
      "adversarial-refutation",
      "audit:adversarial-refutation",
      "role=" + adversarialRefutationRow.roleId + " refuted=" + !!adversarialRefutationRow.refuted + " executed=" + !!adversarialRefutationRow.executed,
      adversarialRefutationRow,
    );
  }
  if (triangulateRow) {
    add(
      proofs,
      "triangulate",
      "audit:triangulate",
      "accepted=" + !!triangulateRow.accepted + " independence=" + triangulateRow.independenceScore + " conflict=" + (triangulateRow.conflict ?? ""),
      triangulateRow,
    );
  }
  if (triangulationRuntimePolicyRow) {
    add(
      proofs,
      "triangulation-runtime-policy",
      "audit:triangulation-runtime-policy",
      "mode=" + (triangulationRuntimePolicyRow.mode || "") + " agentMs=" + triangulationRuntimePolicyRow.agentMs + " maxTurns=" + triangulationRuntimePolicyRow.maxTurns + " refuterMs=" + triangulationRuntimePolicyRow.refuterMs,
      triangulationRuntimePolicyRow,
    );
  }
  if (verifierFabricRow) {
    add(
      proofs,
      "verifier-fabric",
      "audit:verifier-fabric.traveler",
      "stations=" + verifierFabricRow.stationCount + " passed=" + (verifierFabricRow.passedStations || []).length + " failed=" + (verifierFabricRow.failedStations || []).length + " oracle=" + (verifierFabricRow.oracle || ""),
      verifierFabricRow,
    );
  }
  if (populationSelectionAudit) {
    add(
      proofs,
      "population-selection",
      "audit:population-selection",
      "paired=" + populationSelectionAudit.pairedTasks + " newSolves=" + populationSelectionAudit.newSolves.length + " regressions=0",
      populationSelectionAudit,
    );
  }
  if (toolCompoundingAudit) {
    add(
      proofs,
      "tool-compounding",
      "audit:tool-compounding",
      "kept=" + toolCompoundingAudit.keptNames.join("|") + " dropped=" + (toolCompoundingAudit.droppedCount ?? ""),
      toolCompoundingAudit,
    );
  }
  if (toolForgeExposureAudit) {
    add(
      proofs,
      "tool-forge-exposure-policy",
      "audit:tool-forge-exposure-policy",
      "bench=" + (toolForgeExposureAudit.benchmark || "") + " lean=" + toolForgeExposureAudit.leanToolBench + " directArchiveLimit=" + toolForgeExposureAudit.directArchiveLimit,
      toolForgeExposureAudit,
    );
  }
  if (toolContextSuitabilityAudit) {
    add(
      proofs,
      "tool-context-suitability",
      "audit:tool-context-suitability",
      "bench=" + (toolContextSuitabilityAudit.benchmark || "") + " checked=" + (toolContextSuitabilityAudit.checkedCount ?? "") + " rejected=" + (toolContextSuitabilityAudit.rejectedCount ?? ""),
      toolContextSuitabilityAudit,
    );
  }
  if (toolUsePressureAudit) {
    add(
      proofs,
      "tool-use-pressure",
      "audit:tool-use-pressure",
      "active=" + toolUsePressureAudit.active + " severity=" + toolUsePressureAudit.severity + " forgedPassRows=" + (toolUsePressureAudit.forgedPassRows ?? "") + " usefulTools=" + (toolUsePressureAudit.usefulTools ?? ""),
      toolUsePressureAudit,
    );
  }
  if (toolForgePreflightAudit) {
    add(
      proofs,
      "tool-forge-preflight",
      "audit:tool-forge-preflight",
      "event=" + (toolForgePreflightAudit.event || "") + " active=" + toolForgePreflightAudit.active + " requiredTool=" + toolForgePreflightAudit.requiredTool + " denialCount=" + (toolForgePreflightAudit.denialCount ?? ""),
      toolForgePreflightAudit,
    );
  }
  if (safeModifyAudit) {
    add(
      proofs,
      "safe-modify",
      "audit:safe-modify",
      "committed=true rollbackOk=true withheldUnverified=true",
      safeModifyAudit,
    );
  }
  if (repairOrganAudit) {
    add(
      proofs,
      "repair-organ",
      "audit:repair-organ",
      "verified=true fixed=true delta=" + repairOrganAudit.delta,
      repairOrganAudit,
    );
  }
  if (pruneOrganAudit) {
    add(
      proofs,
      "prune-organ",
      "audit:prune-organ",
      "pruned=true noRegression=true restoredLoadBearing=true",
      pruneOrganAudit,
    );
  }
  if (societyMutationEvaluatorAudit) {
    add(
      proofs,
      "society-mutation-evaluator",
      "audit:society-mutation-evaluator",
      "parent=" + societyMutationEvaluatorAudit.parentScore + " child=" + societyMutationEvaluatorAudit.childScore + " coverageOk=true",
      societyMutationEvaluatorAudit,
    );
  }

  if (hasKind("matrix-lineage-society")) {
    const row = latestKind("matrix-lineage-society");
    add(proofs, "lineage-society", "audit:matrix-lineage-society", "mode=" + row.mode + " slots=" + row.populationSlots, row);
    add(proofs, "global-worker-lineage", "audit:matrix-lineage-society", "assignments=" + Object.keys(row.assignments || {}).length, row);
    add(proofs, "fleet-topology", "audit:matrix-lineage-society", "lineageCount=" + row.lineageCount, row);
  }
  if (hasKind("task-profile")) {
    const row = latestKind("task-profile");
    add(proofs, "task-profile", "audit:task-profile", "profile=" + row.profile + " artifact=" + row.artifactKind + " roles=" + (row.rolePipeline || []).length, row);
  }
  if (hasKind("lineage-worker-dispatch") || hasKind("lineage-worker-result")) {
    const row = latestKind("lineage-worker-result") || latestKind("lineage-worker-dispatch");
    add(proofs, "lineage-execution", "audit:lineage-worker-dispatch/result", "lineage=" + row.lineage + " candidates=" + (row.candidates ?? ""), row);
  }
  if (lineageWitness) add(proofs, "lineage-ledger", "audit:witness.lineage-ledger", lineageWitness.item.evidence, lineageWitness.row);
  if (dagWitness) add(proofs, "population", "audit:witness.lineage-dag", dagWitness.item.evidence, dagWitness.row);

  if (hasKind("society-workboard")) {
    const row = latestKind("society-workboard");
    add(proofs, "society-workboard", "audit:society-workboard", "width=" + row.width + " slots=" + row.populationSlots, row);
  }
  if (hasKind("task-batch-tree") || hasKind("task-batch-tree-enabled")) {
    const row = latestKind("task-batch-tree") || latestKind("task-batch-tree-enabled");
    add(proofs, "task-batch-tree", "audit:task-batch-tree", "cells=" + (row.stats?.cells ?? row.width ?? ""), row);
    add(proofs, "elastic-task-tree", "audit:task-batch-tree", "elastic tree participates in active task ecology", row);
  }
  const decomposeRow = latest(auditRows, (row) =>
    row &&
    row.kind === "decompose-tree" &&
    row.mode === "society" &&
    Number(row.nodeCount) > 0 &&
    Array.isArray(row.nodes) &&
    row.nodes.some((node) => node && node.verify)
  );
  if (decomposeRow) {
    add(proofs, "decompose-tree", "audit:decompose-tree", "nodes=" + decomposeRow.nodeCount + " source=" + (decomposeRow.source || "") + " order=" + (decomposeRow.order || []).join(">"), decomposeRow);
  }
  if (hasKind("task-rotation")) {
    const row = latestKind("task-rotation");
    add(proofs, "benchmark-selection", "audit:task-rotation", "benchmark=" + row.benchmark, row);
    add(proofs, "benchmark-fair-queue", "audit:task-rotation", "decision=" + (row.decision?.action || ""), row);
    add(proofs, "task-rotation-policy", "audit:task-rotation", "action=" + (row.decision?.action || ""), row);
    add(proofs, "task-attempt-store", "audit:task-rotation", "attemptsSpent=" + (row.attemptsSpent ?? ""), row);
  }

  for (const row of auditRows.filter(validTaskLifecycleOrganEffect)) {
    add(
      proofs,
      row.organId,
      taskLifecycleOrganSignal(row.organId),
      row.evidence,
      row,
    );
  }

  if (committee) {
    const roleCount = committee.roles.length;
    const candidates = Number(committee.candidates) || 0;
    const wave = committee.executionWaves || {};
    add(proofs, "task-cell-capacity", "audit:cell-committee-staffed", "innerCells=" + (wave.innerCellCount ?? roleCount) + " roles=" + roleCount, committee);
    add(proofs, "task-cell-context", "audit:cell-committee-staffed", "task-local candidates=" + candidates + " roles=" + roleCount, committee);
    add(proofs, "society-cell-committee", "audit:cell-committee-staffed", "roles=" + committee.roles.join("|"), committee);
    add(proofs, "cell-staffing-policy", "audit:cell-committee-staffed", "worked=" + (committee.worked || []).length + " candidates=" + candidates, committee);
    add(proofs, "task-cell-scheduler", "audit:cell-committee-staffed", "mode=" + (committee.schedule?.mode || "") + " concurrency=" + (wave.concurrency ?? ""), committee);
    if (committee.cellGenome) {
      add(proofs, "society-cell-genome", "audit:cell-committee-staffed.cellGenome", "variants=" + (committee.cellGenome.variants || []).length, committee);
    }
    if (candidates > 0 && ledgerOracle) {
      add(proofs, "task-cell-artifact-policy", "audit+ledger:committee-candidates-oracle", "candidates=" + candidates + " oracle=" + ledgerOracle.oracle, ledgerOracle);
    }
  }
  if (cellArtifactGate) {
    const decision = cellArtifactGate.decision || {};
    add(
      proofs,
      "task-cell-artifact-policy",
      "audit:cell-artifact-gate",
      "reason=" + (decision.reason || "") + " candidates=" + (decision.candidateCount ?? cellArtifactGate.candidates ?? "") + " queued=" + !!cellArtifactGate.queued,
      cellArtifactGate,
    );
  }
  if (meshIntent || meshOutcome) {
    const row = meshOutcome || meshIntent;
    add(proofs, "task-cell-mesh-protocol", "audit:cell-mesh-intent/outcome", "delivered=" + (row.meshStats?.delivered ?? row.delivered ?? ""), row);
  }
  if (roleEvidenceAudit) {
    add(proofs, "task-cell-role-evidence", "audit:cell-role-evidence", roleEvidenceAudit.content, roleEvidenceAudit);
    add(proofs, "society-mesh", "audit:cell-role-evidence", "delivered=" + roleEvidenceAudit.delivered + " role=" + roleEvidenceAudit.role, roleEvidenceAudit);
  } else if (roleEvidence) {
    add(proofs, "task-cell-role-evidence", "mesh:role-evidence", roleEvidence.content, null);
    add(proofs, "society-mesh", "mesh:role-evidence", roleEvidence.content, null);
  }
  if (delegateFinalizer) {
    add(proofs, "delegate-discipline", "audit:delegate-artifact-finalizer", "role=" + (delegateFinalizer.role || "") + " reason=" + (delegateFinalizer.reason || ""), delegateFinalizer);
    add(proofs, "artifact-finalizer", "audit:delegate-artifact-finalizer", delegateFinalizer.error || delegateFinalizer.queueReason || delegateFinalizer.reason || "", delegateFinalizer);
  }
  if (delegateSoftFinalize) {
    const outcome = delegateSoftFinalize.outcome || {};
    add(
      proofs,
      "delegate-soft-finalize",
      "audit:delegate-soft-finalize",
      "role=" + (delegateSoftFinalize.role || outcome.role || "") + " runMs=" + (outcome.runMs ?? "") + " reserveMs=" + (outcome.reserveMs ?? "") + " finalizerOk=" + !!outcome.finalizerOk + " fallback=" + !!outcome.fallbackQueued,
      delegateSoftFinalize,
    );
  }
  if (candidateArtifactRepair) {
    add(
      proofs,
      "candidate-artifact-repair",
      "audit:candidate-artifact-repair",
      "queued=" + !!candidateArtifactRepair.queued + " before=" + (candidateArtifactRepair.candidateCountBefore ?? "") + " after=" + (candidateArtifactRepair.candidateCountAfter ?? "") + " role=" + (candidateArtifactRepair.role || ""),
      candidateArtifactRepair,
    );
  }
  if (candidateOracleReadiness) {
    add(
      proofs,
      "candidate-oracle-readiness",
      "audit:candidate-oracle-readiness",
      "status=" + (candidateOracleReadiness.status || "") + " action=" + (candidateOracleReadiness.action || "") + " selectedVerified=" + (candidateOracleReadiness.selected?.verified ?? "") + " selectedRepair=" + (candidateOracleReadiness.selected?.repairDerived ?? ""),
      candidateOracleReadiness,
    );
  }
  if (candidatePatchNonvacuityRow) {
    add(
      proofs,
      "candidate-patch-nonvacuity",
      "audit:candidate-admission-rejected.nonvacuity",
      "reason=" + sample(candidatePatchNonvacuityRow.reason || candidatePatchNonvacuityRow.qualityStatus?.nonvacuity?.reason || "", 140),
      candidatePatchNonvacuityRow,
    );
  }
  if (sweToolBackedArtifactRow) {
    const progress = sweToolBackedArtifactRow.progress || {};
    add(
      proofs,
      "swe-tool-backed-artifact",
      "audit:" + sweToolBackedArtifactRow.kind,
      "role=" + (sweToolBackedArtifactRow.role || "") +
        " event=" + (sweToolBackedArtifactRow.event || "") +
        " queued=" + String(!!(sweToolBackedArtifactRow.candidateQueued || sweToolBackedArtifactRow.verifiedQueued)) +
        " usedTools=" + (Array.isArray(sweToolBackedArtifactRow.usedTools) ? sweToolBackedArtifactRow.usedTools.join("|") : (progress.usedTools || []).join("|")),
      sweToolBackedArtifactRow,
    );
  }
  if (sweToolBackedRepairRow) {
    add(
      proofs,
      "swe-tool-backed-repair",
      "audit:" + sweToolBackedRepairRow.kind,
      "method=" + (sweToolBackedRepairRow.method || "") +
        " queued=" + String(!!(sweToolBackedRepairRow.candidateQueued || sweToolBackedRepairRow.queued)) +
        " usedTools=" + (Array.isArray(sweToolBackedRepairRow.usedTools) ? sweToolBackedRepairRow.usedTools.join("|") : ""),
      sweToolBackedRepairRow,
    );
  }
  if (sweProducerProofDemotionRow) {
    add(
      proofs,
      "swe-producer-proof-demotion",
      "audit:swe-producer-proof-demotion",
      "candidateDemoted=" + String(!!sweProducerProofDemotionRow.candidateDemoted) + " reason=" + sample(sweProducerProofDemotionRow.reason || "", 100),
      sweProducerProofDemotionRow,
    );
  }
  if (tb2WorkContainerQuality) {
    add(
      proofs,
      "tb2-work-container-quality",
      "audit:tb2-work-container-quality",
      "ok=" + String(tb2WorkContainerQuality.ok === true) + " weak=" + String(tb2WorkContainerQuality.weak === true) + " reason=" + (tb2WorkContainerQuality.reason || "") + " materialSourceCount=" + (tb2WorkContainerQuality.materialSourceCount ?? ""),
      tb2WorkContainerQuality,
    );
  }
  if (oracleBoundary) {
    add(
      proofs,
      "oracle-boundary",
      "audit:oracle-boundary",
      "phase=" + (oracleBoundary.phase || "") + " oracle=" + (oracleBoundary.oracle || "") + " elapsedMs=" + (oracleBoundary.elapsedMs ?? "") + " timeoutMs=" + (oracleBoundary.timeoutMs ?? ""),
      oracleBoundary,
    );
  }
  if (producerProofObligation) {
    add(
      proofs,
      "producer-proof-obligation",
      "audit:producer-proof-obligation",
      "phase=" + (producerProofObligation.phase || "") + " role=" + (producerProofObligation.role || producerProofObligation.decision?.role || "") + " verified=" + (producerProofObligation.verifiedCandidateQueued ?? ""),
      producerProofObligation,
    );
  }
  if (producerProofDelegateDiscipline) {
    add(
      proofs,
      "producer-proof-delegate-discipline",
      "audit:producer-proof-delegate-discipline",
      "event=" + (producerProofDelegateDiscipline.event || "") + " action=" + (producerProofDelegateDiscipline.decision?.action || "") + " requiredTool=" + (producerProofDelegateDiscipline.decision?.requiredTool || ""),
      producerProofDelegateDiscipline,
    );
  }
  if (producerSmokeProofRow) {
    add(
      proofs,
      "producer-smoke-proof",
      "audit:producer-smoke-proof",
      "by=" + (producerSmokeProofRow.by || "") + " exitCode=" + (producerSmokeProofRow.exitCode ?? "") + " queued=" + !!producerSmokeProofRow.queued + " strength=" + (producerSmokeProofRow.strength || "") + " strong=" + String(producerSmokeProofRow.strong === true),
      producerSmokeProofRow,
    );
  }
  if (artifactProgressGuardRow) {
    add(
      proofs,
      "artifact-progress-guard",
      "audit:artifact-progress-guard",
      "tool=" + (artifactProgressGuardRow.signal.toolName || "") + " turn=" + (artifactProgressGuardRow.signal.turn ?? "") + " action=" + artifactProgressGuardRow.signal.evidence.action,
      artifactProgressGuardRow,
    );
  }

  if (hasKind("member-wall-exit") || hasKind("task-cell-wall-exit")) {
    const row = latestKind("task-cell-wall-exit") || latestKind("member-wall-exit");
    add(proofs, "runtime-timebox", "audit:wall-exit", "kind=" + row.kind + " member=" + (row.member || ""), row);
  }
  if (heavyCommittee) {
    add(proofs, "heavy-runtime-policy", "audit:cell-committee-staffed.schedule", "heavy role wall >= 900000ms", heavyCommittee);
  }

  if (context) {
    add(proofs, "member-context-manager", "context-events:context_assembled", "member=" + context.member + " tokens=" + context.estTokens, context);
    add(proofs, "context-pruning", "context-events:context_assembled", "evicted=" + (context.evicted ?? 0), context);
  }
  if (omegaDesignContext) {
    add(
      proofs,
      "omega-design-context",
      "audit:omega-design-context",
      "chars=" + omegaDesignContext.chars + " max=" + omegaDesignContext.maxChars + " windowTokens=" + omegaDesignContext.windowMaxTokens + " reason=" + (omegaDesignContext.budgetReason || ""),
      omegaDesignContext,
    );
  }
  if (recalledContext) {
    add(proofs, "runtime-recall-bridge", "context-events:recalled-or-engaged", "recalled=" + recalledContext.recalled + " engaged=" + recalledContext.engaged, recalledContext);
  }
  if (memoryTransferFilterRow) {
    add(
      proofs,
      "memory-transfer-filter",
      "context-events:memory_transfer_filter",
      "candidates=" + memoryTransferFilterRow.candidates + " admitted=" + memoryTransferFilterRow.admitted + " filtered=" + memoryTransferFilterRow.filtered,
      memoryTransferFilterRow,
    );
  }
  if (lineageMemoryRow) {
    add(
      proofs,
      "lineage-memory",
      "audit:lineage-memory",
      "agent=" + lineageMemoryRow.agentId + " mode=" + lineageMemoryRow.namespaceMode + " chain=" + lineageMemoryRow.readChain.join(">"),
      lineageMemoryRow,
    );
  }
  if (memoryWitness) add(proofs, "brain-memory", "audit:witness.memory", memoryWitness.item.evidence, memoryWitness.row);

  if (ledgerOracle) {
    add(proofs, "verify-by-execution", "ledger:oracle", "oracle=" + ledgerOracle.oracle + " reason=" + (ledgerOracle.reason || ""), ledgerOracle);
    add(proofs, "acceptance-gate", "ledger:oracle", "candidates=" + (ledgerOracle.candidates ?? "") + " oracle=" + ledgerOracle.oracle, ledgerOracle);
    add(proofs, "certification-policy", "ledger:oracle", "verifierImmediate=" + (ledgerOracle.verifierImmediate ?? ""), ledgerOracle);
    add(proofs, "fitness-attribution", "ledger:oracle", "membersWorked=" + (ledgerOracle.membersWorked ?? ""), ledgerOracle);
  }
  if (hasKind("post-oracle-repair-plan")) {
    const row = latestKind("post-oracle-repair-plan");
    add(proofs, "post-oracle-repair-plan", "audit:post-oracle-repair-plan", "classes=" + (row.failureClasses || []).join("|") + " roles=" + (row.roles || []).length, row);
  }
  if (freshOracle) {
    add(proofs, "honest-scoreboard", "ledger:fresh-pass@1-oracle", "fresh=" + freshOracle.fresh + " recalled=" + freshOracle.recalled + " oracle=" + freshOracle.oracle, freshOracle);
  }

  if (hasKind("witness")) add(proofs, "self-witness", "audit:witness", "latest witness components=" + latestKind("witness").components, latestKind("witness"));
  if (hasKind("self-heal-plan")) add(proofs, "self-heal", "audit:self-heal-plan", "repair=" + latestKind("self-heal-plan").repair + " forge=" + latestKind("self-heal-plan").forge, latestKind("self-heal-plan"));
  if (hasKind("autonomy-trace-observer")) add(proofs, "autonomy-trace-observer", "audit:autonomy-trace-observer", "issues=" + (latestKind("autonomy-trace-observer").issues || []).length, latestKind("autonomy-trace-observer"));
  if (hasKind("society-improvement-organ")) add(proofs, "society-improvement-organ", "audit:society-improvement-organ", "issues=" + latestKind("society-improvement-organ").issues, latestKind("society-improvement-organ"));
  if (hasKind("matrix-v2-goal")) add(proofs, "matrix-feedback-loop", "audit:matrix-v2-goal", "goal=" + latestKind("matrix-v2-goal").activeGoal, latestKind("matrix-v2-goal"));

  if (hasKind("society-genome")) add(proofs, "society-genome", "audit:society-genome", "fingerprint=" + latestKind("society-genome").fingerprint, latestKind("society-genome"));
  if (hasKind("society-genome-credit")) add(proofs, "society-mutation-queue", "audit:society-genome-credit", "events=" + latestKind("society-genome-credit").events, latestKind("society-genome-credit"));
  if (mutationRows.length) {
    add(proofs, "society-mutation-queue", "mutation-ledger:society-mutation-queue", "rows=" + mutationRows.length, mutationRows[mutationRows.length - 1]);
    if (mutationRows.some((row) => row && row.actuationPlan)) {
      add(proofs, "society-mutation-actuator", "mutation-ledger:actuationPlan", "actuated rows=" + count(mutationRows, (row) => row && row.actuationPlan), mutationRows[mutationRows.length - 1]);
    }
  }
  if (mutationActuationRows.length && mutationActuationRows.some((row) => row && row.actuationPlan)) {
    add(proofs, "society-mutation-actuator", "mutation-actuation-ledger:actuationPlan", "actuated rows=" + count(mutationActuationRows, (row) => row && row.actuationPlan), mutationActuationRows[mutationActuationRows.length - 1]);
  }

  if (hasKind("source-patch-proposal") || hasKind("source-patch-anchored-build-failed")) {
    const row = latestKind("source-patch-proposal") || latestKind("source-patch-anchored-build-failed");
    add(proofs, "source-diff-builder", "audit:source-patch-proposal", "proposalId=" + (row.proposalId || ""), row);
    add(proofs, "source-patch-preflight", "audit:source-patch-proposal", "syntaxOk=" + (row.syntaxOk ?? ""), row);
  }
  if (hasKind("source-patch-proposal-rejected") || hasKind("source-patch-anchored-build-failed")) {
    const row = latestKind("source-patch-proposal-rejected") || latestKind("source-patch-anchored-build-failed");
    add(proofs, "source-rejection-repair-planner", "audit:source-patch-rejected", "reason=" + (row.reason || row.decision || ""), row);
    if (/path|target/i.test(String(row.reason || ""))) {
      add(proofs, "source-path-firewall", "audit:source-patch-rejected", "reason=" + row.reason, row);
    }
  }
  if (hasKind("source-patch-dryrun")) {
    const row = latestKind("source-patch-dryrun");
    add(proofs, "source-edit-contract-context", "audit:source-patch-dryrun", "decision=" + row.decision, row);
    add(proofs, "source-contract-registry", "audit:source-patch-dryrun", "applyOk=" + row.applyOk + " syntaxOk=" + row.syntaxOk, row);
  }
  if (sourceEditPatternRows.length) {
    const row = sourceEditPatternRows[sourceEditPatternRows.length - 1];
    add(proofs, "source-edit-patterns", "store:source-edit-patterns", "rows=" + sourceEditPatternRows.length + " latest=" + (row.outcome || ""), row);
    const nonvacuityRow = latest(sourceEditPatternRows, (item) =>
      (item?.reasons || []).some((reason) => /behavioral no-op|comments\/whitespace|newText are identical/i.test(String(reason)))
    );
    if (nonvacuityRow) {
      add(proofs, "source-nonvacuity", "store:source-edit-patterns.no-op-rejection", "reason=" + sample((nonvacuityRow.reasons || []).join("; "), 120), nonvacuityRow);
    }
  }
  if (sourceLineageCandidate) {
    add(
      proofs,
      "source-diff-builder",
      "source-lineage:candidate-ready",
      "proposal=" + sourceLineageCandidate.proposalId + " files=" + (sourceLineageCandidate.touchedFiles || []).join("|"),
      sourceLineageCandidate,
    );
    add(
      proofs,
      "source-patch-preflight",
      "source-lineage:apply-syntax-commit",
      "applyOk=true syntaxOk=true commit=" + String(sourceLineageCandidate.childCommit).slice(0, 12),
      sourceLineageCandidate,
    );
  }
  if (sourceCanaryDecision) {
    const canary = sourceCanaryDecision.evidence.canary || {};
    add(
      proofs,
      "source-canary-policy",
      "promotion-ledger:source-canary",
      "proposal=" + sourceCanaryDecision.proposalId + " ok=" + (canary.ok ?? "") + " taskSignal=" + (canary.smoke?.taskSignalOk ?? "") + " ledgerRows=" + (canary.smoke?.ledgerRows ?? ""),
      sourceCanaryDecision,
    );
  }
  if (fitnessCanaryMonitorVerdict) {
    const row = fitnessCanaryProofRow(fitnessCanaryMonitorVerdict);
    add(
      proofs,
      "canary-ledger-monitor",
      "fitness-canary:ledger-monitor",
      "candidate=" + (fitnessCanaryMonitorVerdict.run?.monitor?.reason || fitnessCanaryMonitorVerdict.run?.reason || "") +
        " champion=" + (fitnessCanaryMonitorVerdict.championRun?.monitor?.reason || fitnessCanaryMonitorVerdict.championRun?.reason || "") +
        " pairedTasks=" + (fitnessCanaryMonitorVerdict.pairedTasks ?? "") +
        " rows=" + (fitnessCanaryMonitorVerdict.candidateRowsAccrued ?? "") + "/" + (fitnessCanaryMonitorVerdict.championRowsAccrued ?? ""),
      row,
    );
  }
  if (sourceSideEffectDecision) {
    const sideEffectChecks = sourceStructuralChecks(sourceSideEffectDecision).filter((check) =>
      check && check.kind === "source-side-effect-policy"
    );
    const failed = sideEffectChecks.filter((check) => check.ok === false);
    const sampleCheck = failed[0] || sideEffectChecks[0] || {};
    add(
      proofs,
      "source-side-effect-policy",
      "promotion-ledger:source-side-effect-policy",
      "proposal=" + sourceSideEffectDecision.proposalId + " checks=" + sideEffectChecks.length + " failed=" + failed.length + " file=" + (sampleCheck.file || "") + " line=" + (sampleCheck.line || ""),
      sourceSideEffectDecision,
    );
  }
  if (sourceQualityDecision) {
    const qualityChecks = sourceStructuralChecks(sourceQualityDecision).filter((check) =>
      check && check.kind === "source-quality-policy"
    );
    const failed = qualityChecks.filter((check) => check.ok === false);
    const sampleCheck = failed[0] || qualityChecks[0] || {};
    add(
      proofs,
      "source-quality-policy",
      "promotion-ledger:source-quality-policy",
      "proposal=" + sourceQualityDecision.proposalId + " checks=" + qualityChecks.length + " failed=" + failed.length + " reason=" + sample(sampleCheck.reason || "", 120),
      sourceQualityDecision,
    );
  }
  if (sourceLivePromotion) {
    const advance = sourceLivePromotion.evidence.sourceLiveAdvance || {};
    add(
      proofs,
      "matrix-evolution",
      "promotion-ledger:source-live-advance",
      "proposal=" + sourceLivePromotion.proposalId + " " + String(advance.from || "").slice(0, 12) + "->" + String(advance.to || "").slice(0, 12),
      sourceLivePromotion,
    );
  }
  if (genomeReseedPromotion) {
    const reseed = genomeReseedPromotion.evidence.populationReseed || {};
    add(
      proofs,
      "genome-evolution",
      "promotion-ledger:population-reseed",
      "proposal=" + genomeReseedPromotion.proposalId + " generation=" + reseed.generation + " agents=" + reseed.agentCount + " failed=" + reseed.failed,
      genomeReseedPromotion,
    );
  }
  if (sourceFallbackState) {
    const target = sourceFallbackState.target || {};
    add(
      proofs,
      "source-regression-fallback",
      "matrix-state:source-regression-fallback",
      "target=" + (target.proposalId || target.matrixId || "") + " " + String(target.currentCommit || "").slice(0, 12) + "->" + String(target.previousCommit || "").slice(0, 12),
      sourceFallbackState,
    );
  }

  if (liveForgedToolCount > 0) {
    add(proofs, "tool-lifecycle", "tool-store:forged-org-tools", "tools=" + liveForgedToolCount, forgedWitness?.row || null);
    add(proofs, "organ-forge", "tool-store:forged-org-tools", "tools=" + liveForgedToolCount, forgedWitness?.row || null);
  }
  if (toolUseRow) {
    const toolNames = [...(toolUseRow.priorToolNames || []), ...(toolUseRow.toolNames || [])];
    if (toolNames.some((name) => ["run_bash", "read_file", "write_file", "list_dir", "grep", "propose_source_patch"].includes(String(name)))) {
      add(proofs, "basic-tools", "audit:matrix-actuation-finalizer.tools", "tools=" + [...new Set(toolNames)].join("|"), toolUseRow);
    }
  }
  if (pythonToolUseRow) {
    add(proofs, "python-runtime", "audit:matrix-actuation-finalizer.run_python", "run_python used in prior tool history", pythonToolUseRow);
  }
  if (ledgerRows.some((row) => Array.isArray(row.forged) && row.forged.length)) {
    const row = latest(ledgerRows, (item) => Array.isArray(item.forged) && item.forged.length);
    add(proofs, "tool-compounding", "ledger:forged-tools", "forged=" + row.forged.join("|"), row);
  }

  const active = [...proofs.values()].sort((a, b) => a.organId.localeCompare(b.organId));
  const activeIds = new Set(active.map((row) => row.organId));
  const missingCore = CORE_TASK_CELL_RUNTIME_ORGANS.filter((id) => !activeIds.has(id));
  return {
    protocol: ORGAN_ACTIVATION_PROOF_PROTOCOL,
    active,
    activeIds,
    missingCore,
    counts: {
      auditRows: auditRows.length,
      ledgerRows: ledgerRows.length,
      contextRows: contextRows.length,
      mutationRows: mutationRows.length,
      mutationActuationRows: mutationActuationRows.length,
      sourceEditPatternRows: sourceEditPatternRows.length,
      sourceLineageRows: sourceLineageRows.length,
      promotionDecisionRows: promotionDecisionRows.length,
      fitnessCanaryRows: fitnessCanaryRows.length,
      matrixState: matrixState ? 1 : 0,
      meshMessages: meshMessages(meshDoc).length,
      forgedTools: forgedToolCount(forgedTools),
      specialists: specialistCount(specialists),
    },
  };
}

export function activationRowsForCatalog(catalog = [], proof = proveOrganActivations()) {
  const byId = new Map((proof.active || []).map((row) => [row.organId, row]));
  return (Array.isArray(catalog) ? catalog : []).map((organ) => {
    const active = byId.get(organ.id);
    return {
      organ_id: organ.id,
      layer: organ.layer,
      activation_status: active ? "RUNTIME_ACTIVE" : "NO_RUNTIME_SIGNAL",
      signal: active ? active.signal : "",
      evidence: active ? active.evidence : "No concrete runtime signal found in supplied audit/ledger/context inputs.",
      latest_ts: active ? active.ts : "",
      task_key: active ? active.taskKey : "",
    };
  });
}

export function summarizeOrganActivationProof({ catalog = [], proof = proveOrganActivations(), coreOrgans = CORE_TASK_CELL_RUNTIME_ORGANS } = {}) {
  const rows = activationRowsForCatalog(catalog, proof);
  const active = rows.filter((row) => row.activation_status === "RUNTIME_ACTIVE");
  const inactive = rows.filter((row) => row.activation_status !== "RUNTIME_ACTIVE");
  const activeIds = new Set(active.map((row) => row.organ_id));
  const missingCore = (Array.isArray(coreOrgans) ? coreOrgans : []).filter((id) => !activeIds.has(id));
  return {
    protocol: ORGAN_ACTIVATION_PROOF_PROTOCOL,
    activeCount: active.length,
    inactiveCount: inactive.length,
    coreActive: (Array.isArray(coreOrgans) ? coreOrgans.length : 0) - missingCore.length,
    coreTotal: Array.isArray(coreOrgans) ? coreOrgans.length : 0,
    missingCore,
    inactiveIds: inactive.map((row) => row.organ_id),
    activeSample: active.slice(0, 24).map((row) => ({
      organId: row.organ_id,
      signal: row.signal,
      taskKey: row.task_key,
    })),
    counts: proof.counts || {},
  };
}

function runSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("FAIL", name));
  const witnessAudit = (ts, ...report) => ({ ts, kind: "witness", report });
  const auditRows = [
    { ts: "2026-01-01T00:00:00.000Z", kind: "task-rotation", benchmark: "tb2", task: "hard", attemptsSpent: 1, decision: { action: "cooldown" } },
    { ts: "2026-01-01T00:00:00.500Z", kind: "task-profile", benchmark: "tb2", task: "hard", profile: "tb2", artifactKind: "environment", rolePipeline: ["lead", "test_runner"] },
    { ts: "2026-01-01T00:00:01.000Z", kind: "cell-mesh-intent", benchmark: "tb2", task: "hard", delivered: 56, meshStats: { delivered: 56 } },
    { ts: "2026-01-01T00:00:01.500Z", kind: "decompose-tree", benchmark: "tb2", task: "hard", mode: "society", source: "fallback", nodeCount: 2, order: ["n1", "n2"], nodes: [{ id: "n1", role: "explore", verify: "real observation exists" }, { id: "n2", role: "test", verify: "oracle output available", dependsOn: ["n1"] }] },
    { ts: "2026-01-01T00:00:01.700Z", kind: "reasoning-frontier", benchmark: "tb2", task: "hard", control: { action: "form-falsifiable-hypothesis", mode: "understand", score: 0.2 }, selfQuestions: ["acceptance", "falsifier"], checks: ["local-repro"], routeHints: ["Route uncertainty to a role that matches it."] },
    { ts: "2026-01-01T00:00:01.800Z", kind: "pressure-policy", benchmark: "tb2", task: "hard", injected: true, assessment: { quadrant: "threat", appraisal: -0.2, controllability: 0.5 }, policy: { regimeSwitch: "threat-reframe", directive: "[PRESSURE:threat] focus one thread", parallelism: 1, decomposeToSubGoal: true } },
    { ts: "2026-01-01T00:00:01.900Z", kind: "evolution-drives", benchmark: "tb2", task: "hard", selectedDrive: "anti-thrash", driveAction: "research", downstreamAction: "research", routeChange: true, recentFailureCount: 4 },
    { ts: "2026-01-01T00:00:01.940Z", kind: "independent-verify", protocol: "omega-independent-verify/v1", benchmark: "tb2", task: "hard", roleId: "reviewer", verdict: "PASS", admissible: true, independenceScore: 1, effectiveVotes: 1, guardFailures: [] },
    { ts: "2026-01-01T00:00:01.950Z", kind: "adversarial-refutation", protocol: "omega-adversarial-refutation/v1", benchmark: "tb2", task: "hard", roleId: "red_teamer", refuted: false, executed: true, admitted: false, reproduced: false, reason: "survived: EXECUTED check exited 0" },
    { ts: "2026-01-01T00:00:01.960Z", kind: "triangulate", protocol: "omega-triangulate/v1", benchmark: "tb2", task: "hard", accepted: false, independenceScore: 0.8, conflict: 0.2, transcript: [{ id: "re_performer", verdict: "pass" }, { id: "red_teamer", verdict: "pass" }, { id: "reviewer", verdict: "fail" }] },
    { ts: "2026-01-01T00:00:01.965Z", kind: "triangulation-runtime-policy", protocol: "omega-triangulation-runtime-policy/v0", benchmark: "tb2", task: "hard", mode: "bounded-probe", hardProbe: true, agentMs: 30000, maxTurns: 3, refuterMs: 15000, reason: "hard-probe-bounded" },
    { ts: "2026-01-01T00:00:01.970Z", kind: "verifier-fabric", protocol: "omega-verifier-fabric/v0", benchmark: "tb2", task: "hard", travelerOk: false, oracle: "fail", stationCount: 4, passedStations: ["candidate-artifact", "acceptance-gate", "execution-oracle"], failedStations: ["oracle-verdict"], skippedStations: [], stations: [{ id: "candidate-artifact", required: true, passed: true }, { id: "acceptance-gate", required: true, passed: true }, { id: "execution-oracle", required: true, passed: true }, { id: "oracle-verdict", required: true, passed: false }] },
    { ts: "2026-01-01T00:00:02.000Z", kind: "cell-mesh-outcome", benchmark: "tb2", task: "hard", delivered: 56, meshStats: { delivered: 248 } },
    {
      ts: "2026-01-01T00:00:03.000Z",
      kind: "cell-committee-staffed",
      benchmark: "tb2",
      task: "hard",
      roles: ["a", "b", "c", "d", "e", "f", "g", "h"],
      worked: ["lead", "a", "b", "c", "d", "e", "f", "g", "h"],
      candidates: 8,
      schedule: { mode: "bounded-role-wave", slices: [{ wallMs: 900000 }] },
      executionWaves: { innerCellCount: 8, concurrency: 8 },
      cellGenome: { variants: [{ id: "v1" }] },
    },
    { ts: "2026-01-01T00:00:03.200Z", kind: "cell-specialist-gap", benchmark: "tb2", task: "hard", plan: { needsSpecialist: true, capability: "QEMU KVM Alpine Linux SSH virtualization debugging" }, result: { ok: false } },
    { ts: "2026-01-01T00:00:03.500Z", kind: "delegate-artifact-finalizer", benchmark: "tb2", task: "hard", role: "h", reason: "delegate-timeout", queueReason: "empty artifact" },
    { ts: "2026-01-01T00:00:03.600Z", kind: "delegate-soft-finalize", benchmark: "tb2", task: "hard", role: "h", outcome: { protocol: "omega-delegate-soft-finalize/v0", enabled: true, role: "h", runMs: 90000, reserveMs: 30000, finalizerOk: false, fallbackQueued: true, candidateCount: 8 } },
	    { ts: "2026-01-01T00:00:03.650Z", kind: "candidate-artifact-repair", protocol: "omega-candidate-artifact-repair/v0", benchmark: "tb2", task: "hard", role: "candidate_repair_surgeon", queued: true, candidateCountBefore: 8, candidateCountAfter: 9 },
			    { ts: "2026-01-01T00:00:03.675Z", kind: "candidate-oracle-readiness", protocol: "omega-candidate-oracle-readiness/v0", benchmark: "tb2", task: "hard", action: "warn", status: "repair-from-timeout-artifacts", reason: "selected-repair-derived-from-unverified-timeout-artifacts", selected: { verified: 0, repairDerived: 1 }, all: { timeoutDerived: 8, verified: 0 } },
    { ts: "2026-01-01T00:00:03.676Z", kind: "candidate-admission-rejected", benchmark: "swe", task: "hard", reason: "swe patch quality failed: swe patch nonvacuity failed: dummy/comment-only SWE patch: dummy", qualityStatus: { nonvacuity: { ok: false, reason: "dummy/comment-only SWE patch: dummy" } } },
    { ts: "2026-01-01T00:00:03.676Z", kind: "swe-tool-backed-artifact-progress", protocol: "omega-swe-tool-backed-artifact/v0", benchmark: "swe", task: "hard", role: "patch_surgeon", event: "blocked", toolName: "read_file", decision: { reason: "post-proof-submit-required" }, progress: { usedTools: ["read_file", "make_patch", "run_command"], counts: { inspection: 5, patchBuilder: 1, proof: 1 } } },
    { ts: "2026-01-01T00:00:03.676Z", kind: "swe-tool-backed-repair", protocol: "omega-swe-tool-backed-repair/v0", benchmark: "swe", task: "hard", method: "swe-tool-backed-repair", usedTools: ["make_patch", "run_command"], candidateQueued: true },
    { ts: "2026-01-01T00:00:03.676Z", kind: "swe-producer-proof-demotion", benchmark: "swe", task: "hard", candidateDemoted: true, reason: "producer proof failed apply" },
			    { ts: "2026-01-01T00:00:03.677Z", kind: "tb2-work-container-quality", protocol: "omega-tb2-work-container-quality/v0", benchmark: "tb2", task: "hard", ok: false, weak: true, reason: "shallow-deliverable-source", pathCount: 4, outputCount: 1, analysisCount: 2, durableSourceCount: 1, materialSourceCount: 0, shallowSourceCount: 1, factCount: 1 },
			    { ts: "2026-01-01T00:00:03.680Z", kind: "oracle-boundary", protocol: "omega-oracle-boundary/v0", benchmark: "tb2", task: "hard", phase: "finish", oracle: "fail", elapsedMs: 12000, timeoutMs: 900000, candidates: 1 },
			    { ts: "2026-01-01T00:00:03.685Z", kind: "post-oracle-repair-plan", protocol: "omega-post-oracle-repair-plan/v0", benchmark: "tb2", task: "hard", planId: "porp-tb2-hard", failureClasses: ["compile-or-build-failure", "behavior-mismatch"], roles: ["problem_framer", "patch_surgeon", "test_runner"], requiredLoop: ["reproduce", "localize", "repair", "smoke", "submit"], evidence: { membersWorked: 9, meshDelivered: 271, candidateCount: 9 } },
			    { ts: "2026-01-01T00:00:03.690Z", kind: "producer-proof-obligation", benchmark: "tb2", task: "hard", phase: "decision", decision: { protocol: "omega-producer-proof-obligation/v0", needsProofDelegate: true, role: "test_runner", requiredTool: "run_task_smoke", summary: { total: 8, gradable: 8, verified: 0 } } },
	    { ts: "2026-01-01T00:00:03.695Z", kind: "producer-proof-delegate-discipline", protocol: "omega-producer-proof-delegate-discipline/v0", benchmark: "tb2", task: "hard", event: "blocked-non-proof-tool", decision: { action: "block", reason: "setup-budget-exhausted-before-proof-tool", requiredTool: "run_task_smoke" } },
	    { ts: "2026-01-01T00:00:03.700Z", kind: "producer-smoke-proof", protocol: "omega-producer-smoke-proof/v0", benchmark: "tb2", task: "hard", by: "patch_surgeon", command: "python3 /app/public_check.py", ok: true, exitCode: 0, queued: true, candidateCount: 1 },
    { ts: "2026-01-01T00:00:03.710Z", kind: "artifact-progress-guard", benchmark: "tb2", task: "hard", signal: { protocol: "omega-context-rot-signal/v0", kind: "plan_divergence", toolName: "terminal_exec", turn: 3, disposition: "halt_needs_review", evidence: { protocol: "omega-artifact-progress-guard/v0", benchmark: "tb2", action: "halt-for-artifact-synthesis", reason: "inspection-only-turn-budget-exceeded" } } },
    { ts: "2026-01-01T00:00:03.700Z", kind: "matrix-actuation-finalizer", benchmark: "matrix", task: "self", priorToolNames: ["run_bash", "run_python"], toolNames: ["propose_source_patch"], acted: true },
    { ts: "2026-01-01T00:00:03.800Z", kind: "lineage-memory", protocol: "omega-lineage-memory/v0", agentId: "agent-tb2-deep-000", enabled: true, namespaceMode: "per-lineage-dir", brainDir: "/brain/lineages/agent-tb2-deep-000", expectedDir: "/brain/lineages/agent-tb2-deep-000", brainDirMatches: true, readChain: ["agent-tb2-deep-000"], inheritanceBase: null, routeKey: "lin:agent-tb2-deep-000:task:tb2", sharedRouteKey: "global:insight" },
    { ts: "2026-01-01T00:00:03.850Z", kind: "omega-design-context", enabled: true, chars: 188844, maxChars: 250000, requestedMaxChars: 250000, budgetMode: "adaptive", windowMaxTokens: 1000000, budgetReason: "within-context-window" },
    { ts: "2026-01-01T00:00:03.900Z", kind: "population-selection", protocol: "omega-population-selection/v0", benchmark: "matrix", task: "self", promote: true, pairedTasks: 1, newSolves: ["tb2:a"], regressions: [] },
    { ts: "2026-01-01T00:00:03.910Z", kind: "tool-compounding", protocol: "omega-tool-compounding/v0", benchmark: "matrix", task: "self", keptNames: ["find_connected_components_2d"], compoundable: 1, droppedCount: 1 },
    { ts: "2026-01-01T00:00:03.915Z", kind: "tool-forge-exposure-policy", protocol: "omega-tool-forge-exposure-policy/v0", benchmark: "tb2", task: "hard", leanToolBench: true, directArchiveLimit: 0, directToolNames: ["run_python", "propose_solution", "forge_tool", "improve_tool", "terminal_exec", "search_tools", "use_tool"], searchableToolNames: ["read_file"] },
    { ts: "2026-01-01T00:00:03.916Z", kind: "tool-context-suitability", protocol: "omega-tool-context-suitability/v0", benchmark: "tb2", task: "hard", checkedCount: 4, rejectedCount: 1, rejectedNames: ["list_files_in_a_given_directory_path"] },
    { ts: "2026-01-01T00:00:03.916Z", kind: "tool-forge-preflight", protocol: "omega-tool-forge-preflight/v0", benchmark: "tb2", task: "hard", member: "toolsmith", active: true, event: "required", requiredTool: "search_tools", denialCount: 0, maxDenials: 3 },
    { ts: "2026-01-01T00:00:03.920Z", kind: "safe-modify", protocol: "omega-safe-modify/v0", benchmark: "matrix", task: "self", committed: true, rollbackOk: true, withheldUnverified: true },
    { ts: "2026-01-01T00:00:03.930Z", kind: "repair-organ", protocol: "omega-repair-organ/v0", benchmark: "matrix", task: "self", verified: true, fixed: true, delta: 8 },
    { ts: "2026-01-01T00:00:03.940Z", kind: "prune-organ", protocol: "omega-prune-organ/v0", benchmark: "matrix", task: "self", pruned: true, noRegression: true, restoredLoadBearing: true },
    { ts: "2026-01-01T00:00:03.950Z", kind: "society-mutation-evaluator", protocol: "omega-society-mutation-evaluator/v0", benchmark: "matrix", task: "self", coverageOk: true, smokeOk: true, noRegression: true, parentScore: 1, childScore: 1 },
  ];
  const ledgerRows = [
    { ts: "2026-01-01T00:00:04.000Z", benchmark: "tb2", task: "hard", fresh: true, recalled: false, oracle: "fail", membersWorked: 9, candidates: 8 },
  ];
  const contextRows = [
    { ts: "2026-01-01T00:00:01.500Z", kind: "context_assembled", benchmark: "tb2", task: "hard", member: "delegate:a", estTokens: 2000, evicted: 0 },
  ];
  const proof = proveOrganActivations({
    auditRows,
    ledgerRows,
    contextRows,
    sourceEditPatternRows: [{ ts: "2026-01-01T00:00:05.000Z", outcome: "accepted", targetFile: "rsi/components/delegate-discipline.mjs" }],
    meshDoc: { messages: [{ content: "[role-evidence] role=a artifact=queued task=tb2:hard" }] },
    specialists: [{ ts: "2026-01-01T00:00:06.000Z", name: "qemu_boot_specialist", cell: "qemu-boot", createdFor: "tb2" }],
  });
  ok("core hard-task organs all activate from synthetic task-cell proof", proof.missingCore.length === 0);
  ok("scheduler active", proof.activeIds.has("task-cell-scheduler"));
  ok("runtime recall stays inactive without recalled/engaged context", !proof.activeIds.has("runtime-recall-bridge"));
  ok("honest scoreboard requires fresh non-recalled oracle", proof.activeIds.has("honest-scoreboard"));
  ok("delegate finalizer activates delegate discipline and artifact finalizer", proof.activeIds.has("delegate-discipline") && proof.activeIds.has("artifact-finalizer"));
  ok("delegate soft-finalize activates from audit", proof.activeIds.has("delegate-soft-finalize"));
  ok("omega design context activates from runtime audit", proof.activeIds.has("omega-design-context"));
		  ok("candidate artifact repair activates from audit", proof.activeIds.has("candidate-artifact-repair"));
		  ok("candidate oracle readiness activates from audit", proof.activeIds.has("candidate-oracle-readiness"));
  ok("candidate patch nonvacuity activates from rejected candidate audit", proof.activeIds.has("candidate-patch-nonvacuity"));
  ok("swe tool-backed artifact activates from runtime audit", proof.activeIds.has("swe-tool-backed-artifact"));
  ok("swe tool-backed repair activates from runtime audit", proof.activeIds.has("swe-tool-backed-repair"));
  ok("swe producer proof demotion activates from runtime audit", proof.activeIds.has("swe-producer-proof-demotion"));
		  ok("tb2 work-container quality activates from audit", proof.activeIds.has("tb2-work-container-quality"));
		  ok("oracle boundary activates from audit", proof.activeIds.has("oracle-boundary"));
		  ok("post-oracle repair plan activates from audit", proof.activeIds.has("post-oracle-repair-plan"));
		  ok("producer proof obligation activates from runtime audit", proof.activeIds.has("producer-proof-obligation"));
		  ok("producer proof delegate discipline activates from runtime audit", proof.activeIds.has("producer-proof-delegate-discipline"));
	  ok("producer smoke proof activates from runtime audit", proof.activeIds.has("producer-smoke-proof"));
  ok("artifact progress guard activates from runtime audit", proof.activeIds.has("artifact-progress-guard"));
  ok("tool history activates basic tools and python runtime", proof.activeIds.has("basic-tools") && proof.activeIds.has("python-runtime"));
  ok("source edit pattern rows activate source-edit-patterns", proof.activeIds.has("source-edit-patterns"));
  ok("specialist archive activates spawn-specialist", proof.activeIds.has("spawn-specialist"));
  ok("specialist gap policy activates from audit", proof.activeIds.has("specialist-gap-policy"));
  ok("task profile activates from runtime audit", proof.activeIds.has("task-profile"));
  ok("decompose-tree activates from verifiable-node audit", proof.activeIds.has("decompose-tree"));
  ok("reasoning-frontier activates from runtime audit", proof.activeIds.has("reasoning-frontier"));
  ok("pressure-policy activates from runtime audit", proof.activeIds.has("pressure-policy"));
  ok("evolution-drives activates from runtime audit", proof.activeIds.has("evolution-drives"));
  ok("independent-verify activates from runtime audit", proof.activeIds.has("independent-verify"));
  ok("adversarial-refutation activates from runtime audit", proof.activeIds.has("adversarial-refutation"));
  ok("triangulate activates from runtime audit", proof.activeIds.has("triangulate"));
  ok("triangulation-runtime-policy activates from runtime audit", proof.activeIds.has("triangulation-runtime-policy"));
  ok("verifier-fabric activates from runtime traveler audit", proof.activeIds.has("verifier-fabric"));
  ok("lineage-memory activates from runtime lineage binding audit", proof.activeIds.has("lineage-memory"));
  ok("population-selection activates from paired selection proof", proof.activeIds.has("population-selection"));
  ok("tool-compounding activates from reusable-tool proof", proof.activeIds.has("tool-compounding"));
  ok("tool forge exposure policy activates from runtime tool surface proof", proof.activeIds.has("tool-forge-exposure-policy"));
  ok("tool context suitability activates from runtime archive filter proof", proof.activeIds.has("tool-context-suitability"));
  ok("safe-modify activates from commit/rollback proof", proof.activeIds.has("safe-modify"));
  ok("repair-organ activates from verified scoped repair proof", proof.activeIds.has("repair-organ"));
  ok("prune-organ activates from no-regression prune proof", proof.activeIds.has("prune-organ"));
  ok("society-mutation-evaluator activates from paired eval proof", proof.activeIds.has("society-mutation-evaluator"));
  const rows = activationRowsForCatalog([{ id: "task-cell-scheduler", layer: "task-ecology" }, { id: "runtime-recall-bridge", layer: "memory" }], proof);
  ok("catalog rows preserve active and inactive statuses", rows[0].activation_status === "RUNTIME_ACTIVE" && rows[1].activation_status === "NO_RUNTIME_SIGNAL");
  const summary = summarizeOrganActivationProof({
    catalog: [{ id: "task-cell-scheduler", layer: "task-ecology" }, { id: "runtime-recall-bridge", layer: "memory" }],
    proof,
    coreOrgans: ["task-cell-scheduler", "runtime-recall-bridge"],
  });
  ok("summary reports active/inactive/core counts", summary.activeCount === 1 && summary.inactiveCount === 1 && summary.coreActive === 1 && summary.coreTotal === 2);
  const healthyMemoryWitness = {
    component: "store:memory.jsonl",
    wired: true,
    working: true,
    evidence: "rows=2 (jsonl); readers=1 [omega-org.mjs]; engaged",
  };
  const validMemoryProof = proveOrganActivations({
    auditRows: [witnessAudit("2026-01-01T00:00:06.900Z", healthyMemoryWitness)],
  });
  ok("healthy wired and working memory witness activates brain-memory", validMemoryProof.activeIds.has("brain-memory"));
  const invalidLatestMemoryWitnesses = [
    {
      name: "wired false",
      component: "store:memory.jsonl",
      wired: false,
      working: true,
      evidence: "rows=2 (jsonl); readers=1 [omega-org.mjs]; engaged",
    },
    {
      name: "working false",
      component: "store:memory.jsonl",
      wired: true,
      working: false,
      evidence: "rows=2 (jsonl); readers=1 [omega-org.mjs]",
    },
    {
      name: "store absent",
      component: "store:memory.jsonl",
      wired: true,
      working: true,
      evidence: "rows=0 (absent); readers=1 [omega-org.mjs]; STORE ABSENT",
    },
  ];
  for (const invalidWitness of invalidLatestMemoryWitnesses) {
    const memoryProof = proveOrganActivations({
      auditRows: [
        witnessAudit("2026-01-01T00:00:06.900Z", healthyMemoryWitness),
        witnessAudit("2026-01-01T00:00:06.910Z", invalidWitness),
      ],
    });
    ok("latest " + invalidWitness.name + " memory witness suppresses older activation", !memoryProof.activeIds.has("brain-memory"));
  }
  const zeroToolWitnessProof = proveOrganActivations({
    auditRows: [witnessAudit("2026-01-01T00:00:06.920Z", {
      component: "counters:forged-org-tools.json",
      wired: true,
      working: true,
      evidence: "tools=0, succ=0, fail=0, toolsWithMovedCounter=0; counters live",
    })],
  });
  ok("zero-tool witness cannot activate tool lifecycle or forge", !zeroToolWitnessProof.activeIds.has("tool-lifecycle") && !zeroToolWitnessProof.activeIds.has("organ-forge"));
  const storedToolProof = proveOrganActivations({ forgedTools: [{ name: "verified-tool" }] });
  ok("nonempty forged-tool store activates tool lifecycle and forge", storedToolProof.activeIds.has("tool-lifecycle") && storedToolProof.activeIds.has("organ-forge"));
  const liveToolWitnessProof = proveOrganActivations({
    auditRows: [witnessAudit("2026-01-01T00:00:06.930Z", {
      component: "counters:forged-org-tools.json",
      wired: true,
      working: true,
      evidence: "tools=2, succ=4, fail=1, toolsWithMovedCounter=1; counters live",
    })],
  });
  ok("positive live-tool witness activates tool lifecycle and forge", liveToolWitnessProof.activeIds.has("tool-lifecycle") && liveToolWitnessProof.activeIds.has("organ-forge"));
  const lifecycleOnly = proveOrganActivations({
    auditRows: [
      {
        ts: "2026-01-01T00:00:07.000Z",
        kind: "task-lifecycle-organ-effect",
        protocol: "omega-task-lifecycle-organ-adapters/v0",
        lifecycleVersion: "omega-task-lifecycle/v1",
        runId: "run-lifecycle",
        treeId: "tree-lifecycle",
        nodeId: "root",
        point: "post-solve",
        organId: "task-cell-scheduler",
        mode: "observe",
        effectOutcome: "evidence",
        organOutcomes: ["advised"],
        factCount: 1,
        benchmark: "tb2",
        task: "lifecycle",
        evidence: "task-cell-scheduler advised: execution waves evaluated: waves=2 concurrency=2",
        facts: [{ sequence: 1, outcome: "advised", evidence: "execution waves evaluated: waves=2 concurrency=2" }],
      },
      {
        ts: "2026-01-01T00:00:07.100Z",
        kind: "task-lifecycle-organ-effect",
        protocol: "omega-task-lifecycle-organ-adapters/v0",
        lifecycleVersion: "omega-task-lifecycle/v1",
        runId: "run-lifecycle",
        treeId: "tree-lifecycle",
        nodeId: "root",
        point: "post-solve",
        organId: "task-cell-role-evidence",
        mode: "observe",
        effectOutcome: "evidence",
        organOutcomes: ["acted"],
        factCount: 1,
        benchmark: "tb2",
        task: "lifecycle",
        evidence: "task-cell-role-evidence acted: role evidence summarized and published: delivered=2",
        facts: [{ sequence: 2, outcome: "acted", evidence: "role evidence summarized and published: delivered=2" }],
      },
      {
        ts: "2026-01-01T00:00:07.200Z",
        kind: "task-lifecycle-organ-effect",
        protocol: "omega-task-lifecycle-organ-adapters/v0",
        lifecycleVersion: "omega-task-lifecycle/v1",
        runId: "run-lifecycle",
        treeId: "tree-lifecycle",
        nodeId: "root",
        point: "pre-solve",
        organId: "task-cell-capacity",
        mode: "observe",
        effectOutcome: "none",
        factCount: 0,
        evidence: "",
        facts: [],
      },
    ],
  });
  ok("completed lifecycle evidence activates its exact core organs", lifecycleOnly.activeIds.has("task-cell-scheduler") && lifecycleOnly.activeIds.has("task-cell-role-evidence"));
  ok("lifecycle scheduler and role signals preserve hard-probe classification", /cell-committee/.test(lifecycleOnly.active.find((row) => row.organId === "task-cell-scheduler").signal) && /role-evidence/.test(lifecycleOnly.active.find((row) => row.organId === "task-cell-role-evidence").signal));
  ok("empty or non-evidence lifecycle rows cannot claim activation", !lifecycleOnly.activeIds.has("task-cell-capacity"));
  const proofWithSelfAudit = proveOrganActivations({ auditRows: [...auditRows, { ts: "2026-01-01T00:00:06.500Z", kind: "organ-activation-proof", protocol: ORGAN_ACTIVATION_PROOF_PROTOCOL, activeCount: 42, inactiveCount: 3, coreActive: 17, coreTotal: 17 }] });
  ok("organ-activation-proof activates from runtime audit", proofWithSelfAudit.activeIds.has("organ-activation-proof"));
  const proofWithRuntimePath = proveOrganActivations({ auditRows: [...auditRows, { ts: "2026-01-01T00:00:06.600Z", kind: "runtime-paths", protocol: "omega-runtime-paths/v0", source: "canonical-core", coreDist: "/core/omega/packages/core/dist/index.js", expectedCoreDist: "/core/omega/packages/core/dist/index.js", matched: true }] });
  ok("runtime-paths activates from runtime audit", proofWithRuntimePath.activeIds.has("runtime-paths"));
  const proofWithTaskFreshness = proveOrganActivations({ auditRows: [...auditRows, { ts: "2026-01-01T00:00:06.700Z", kind: "task-freshness", protocol: "omega-task-freshness/v0", benchmark: "tb2", task: "b", expectedTaskKey: "tb2:b", currentTaskKey: "tb2:b", previousTaskKey: "tb2:a", fresh: true, stale: false, rotatedSincePrevious: true }] });
  ok("task-freshness activates from runtime audit", proofWithTaskFreshness.activeIds.has("task-freshness"));
  const proofWithMatrixSource = proveOrganActivations({
    sourceLineageRows: [
      {
        ts: "2026-01-01T00:00:06.760Z",
        protocol: "omega-rsi-source-proposal/v0",
        proposalId: "src-test",
        decision: "candidate-ready",
        touchedFiles: ["rsi/runtime/omega-org.mjs"],
        applyOk: true,
        syntaxOk: true,
        commitOk: true,
        childCommit: "abc123456789",
      },
    ],
    promotionDecisionRows: [
      {
        ts: "2026-01-01T00:00:06.770Z",
        kind: "source-promotion",
        proposalId: "src-test",
        gateOk: true,
        active: true,
        evidence: {
          canary: {
            protocol: "omega-rsi-source-canary/v0",
            startedAt: "2026-01-01T00:00:06.700Z",
            ok: true,
            smoke: { taskSignalOk: true, ledgerRows: 1 },
          },
          sourceLiveAdvance: { ok: true, from: "111111111111", to: "222222222222" },
          populationReseed: { ok: true, generation: 2, agentCount: 8, failed: 0 },
        },
      },
    ],
    matrixState: {
      updatedAt: "2026-01-01T00:00:06.780Z",
      lastSourceFallbackAt: "2026-01-01T00:00:06.780Z",
      lastSourceFallbackOk: true,
      lastSourceFallbackTarget: {
        protocol: "omega-source-regression-fallback/v0",
        proposalId: "src-bad",
        currentCommit: "333333333333",
        previousCommit: "111111111111",
      },
    },
  });
  ok("source-lineage candidate proof activates source preflight", proofWithMatrixSource.activeIds.has("source-patch-preflight"));
  ok("source canary policy activates from promotion ledger", proofWithMatrixSource.activeIds.has("source-canary-policy"));
  ok("matrix evolution activates from source-live advance", proofWithMatrixSource.activeIds.has("matrix-evolution"));
  ok("genome evolution activates from population reseed", proofWithMatrixSource.activeIds.has("genome-evolution"));
  ok("source regression fallback activates from matrix state", proofWithMatrixSource.activeIds.has("source-regression-fallback"));
  const proofWithFitnessCanaryMonitor = proveOrganActivations({
    fitnessCanaryRows: [
      {
        protocol: "omega-rsi-fitness-canary/v0",
        startedAt: "2026-01-01T00:00:06.772Z",
        finishedAt: "2026-01-01T00:00:06.779Z",
        benchmark: "tb2",
        attemptedTasks: ["tb2:path-tracing-reverse"],
        championAttemptedTasks: ["tb2:path-tracing-reverse"],
        candidateRowsAccrued: 1,
        championRowsAccrued: 1,
        pairedTasks: 1,
        run: {
          monitor: {
            protocol: "omega-canary-ledger-monitor/v0",
            reason: "ledger-sample-complete",
            rows: 1,
            sampleSize: 1,
          },
        },
        championRun: {
          monitor: {
            protocol: "omega-canary-ledger-monitor/v0",
            reason: "ledger-sample-complete",
            rows: 1,
            sampleSize: 1,
          },
        },
      },
    ],
  });
  ok("canary-ledger-monitor activates from paired fitness canary monitor verdict", proofWithFitnessCanaryMonitor.activeIds.has("canary-ledger-monitor"));
  const proofWithSourceSideEffectGate = proveOrganActivations({
    promotionDecisionRows: [
      {
        ts: "2026-01-01T00:00:06.790Z",
        kind: "source-promotion",
        proposalId: "src-bad-debug",
        gateOk: false,
        active: false,
        evidence: {
          status: "held",
          structural: {
            ok: false,
            checks: [
              { file: "rsi/components/candidate-oracle-readiness.mjs", ok: false, kind: "source-side-effect-policy", line: 12, reason: "top-level console.log runs at import time" },
            ],
          },
        },
      },
    ],
  });
  ok("source side-effect policy activates from held promotion structural checks", proofWithSourceSideEffectGate.activeIds.has("source-side-effect-policy"));
  const proofWithSourceQualityGate = proveOrganActivations({
    promotionDecisionRows: [{
      kind: "source-promotion",
      proposalId: "src-quality",
      gateOk: false,
      active: false,
      evidence: {
        status: "held",
        structural: {
          ok: false,
          checks: [
            { file: "rsi/components/society-improvement-organ.mjs", ok: false, kind: "source-quality-policy", reason: "verificationPlan only claims the source gate/dryRun passed" },
          ],
        },
      },
    }],
  });
  ok("source quality policy activates from held promotion structural checks", proofWithSourceQualityGate.activeIds.has("source-quality-policy"));
  const proofWithNoCandidateArtifactGate = proveOrganActivations({
    auditRows: [
      {
        ts: "2026-01-01T00:00:06.795Z",
        kind: "cell-artifact-gate",
        benchmark: "swe",
        task: "hard",
        queued: false,
        candidates: 0,
        decision: {
          protocol: "omega-task-cell-artifact-policy/v0",
          reason: "committee-complete-without-candidate",
          candidateCount: 0,
          needsFinalizer: true,
          yieldToOracle: true,
        },
      },
    ],
  });
  ok("task-cell artifact policy activates from no-candidate artifact gate", proofWithNoCandidateArtifactGate.activeIds.has("task-cell-artifact-policy"));
  const proofWithMemoryTransfer = proveOrganActivations({
    contextRows: [
      {
        ts: "2026-01-01T00:00:06.800Z",
        kind: "memory_transfer_filter",
        protocol: "omega-memory-transfer-filter/v0",
        benchmark: "tb2",
        task: "b",
        member: "delegate:memory_curator",
        candidates: 3,
        sameBenchmark: 2,
        admitted: 1,
        filtered: 1,
        returned: 1,
      },
    ],
  });
  ok("memory-transfer-filter activates from runtime context event", proofWithMemoryTransfer.activeIds.has("memory-transfer-filter"));
  console.log("[organ-activation-proof-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  runSelftest();
}
