// ============================================================================
// omega-org.mjs — THE ONE society-org.
//
// One entry. One MISSION (not one benchmark). The org self-organizes — one org,
// many teams / sub-teams / members — using the core's REAL holonic primitive
// `runSocietyTree`, rooted at the MISSION. It cracks benchmark tasks AND forges
// reusable tools that make the whole society better over time, persisting every
// improvement in one shared omega-brain memory so every future task benefits.
//
// This is one generalized organization whose verifyNode
// is an ORACLE-ROUTER: each sub-task is routed to its EXECUTION-GROUNDED oracle.
//
//   ALL ORGANS LIVE (no stubs off):
//     • emergence       — emergenceProvider = live Gemini (HA Vertex+OpenRouter)
//     • grow-on-struggle — policy maxDepth allows one expansion when a node struggles
//     • mesh            — createSocietyMeshBus, every member coordinates any→any
//     • forge           — members forge_tool → FileForgedToolStore (persists, compounds)
//     • adversarial verify — verifyNode is EXECUTION-grounded (the ARC oracle runs code)
//     • shared memory   — FileVerifiedTreeMemory + FileForgedToolStore at omega-brain/
//     • self-versioning — top loop bumps a generation + lineage on real improvement
//
// Gemini-3.5-Flash ONLY, via the HA provider (Vertex + OpenRouter fallback, same model).
//
// PROOF MODE:  node omega-org.mjs           → live Gemini on ONE ARC task
//              node omega-org.mjs --smoke    → stub provider, plumbing-only (no spend)
//              node omega-org.mjs --task ID  → pick a specific ARC task by id
// ============================================================================
// GRADING (C3b step 2a): grading runs in its own process, the grading service (rsi/runtime/grading-service.mjs), started
// from the pinned base commit with frozen intrinsics. This runner keeps the orchestration only and imports no grader; the
// one verifier it can load is verify-by-execution.mjs, through organ-forge's forge canary, which grades no benchmark task.
// The promote gate does not count this process's verdicts: it grades the answers this runner records
// (OMEGA_GRADING_ANSWERS_FILE) with its own grading service (rsi/runtime/gate-grading.mjs). SWE-bench and Terminal-Bench
// (C3b 2b2): the adapters' oracles still grade here for the runner's own use, on a task view the grading client restores
// (their reference fields are off every task object); the gate grades each recorded artifact again with its own pinned
// harness grader and counts only that.
// IMPORT ORDER (C3b 2a follow-up): the two trusted modules that capture built-ins come first (they import only node:
// built-ins), then runner-intrinsics.mjs, whose evaluation freezes the intrinsic prototypes. Every module evaluated after
// it, static or dynamic, runs on frozen prototypes. This file's own editable dependencies are dynamic imports placed
// after the static imports ("EDITABLE MODULES" below); scripts/check-rsi-grading-isolation.test.mjs checks the order.
import { createGradingClient, isGradingUnavailable } from "./omega-org/grading-client.mjs";
import { createTaskReferences } from "./omega-org/task-reference.mjs";
import { RUNNER_INTRINSICS } from "./omega-org/runner-intrinsics.mjs";
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, readdirSync, unlinkSync, renameSync, rmSync, statSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { coreBasicTools, libraryBasicTools } from "./basic-tools.mjs"; // UNIVERSAL tools: lean CORE direct (web_search/run_bash) + the rest SEARCHABLE (read/write/list/web_fetch/see_image_url/browse_page/browser) so context stays lean.
import { allocateReplicas, selectVersionForTeam, recombineGenomes, upsertVersion, pruneRecords, wilsonInterval, libraryBaseRate, toolContribution, betaBinomialOneSidedBF } from "../components/genome-evolution.mjs"; // population-genetics organ (PURE, unit-tested): fitness-proportional replication, recombination, store-prune logic + D1 contribution-prune + D2 Occam-Bayes gate
import { closeMatrixGoals, compactMatrixGoals, holdMatrixGoalForQuestion, isMatrixGoalTerminalStatus } from "../components/matrix-goal-state.mjs";
import { withSyncFileLock } from "../components/sync-file-lock.mjs";
import { hardenRsiEntryPoint } from "./harden-process.mjs";
import { AGENT_CTX_FILES, isCandidateMode } from "./runner-agent-loads.mjs";
import { loadJson as loadJSON, loadJsonLines as loadJSONL, writeJsonAtomic as writeJSONAtomic } from "./omega-org/json-store.mjs";
import { createRuntimeSecurityPolicy } from "./omega-org/runtime-security-policy.mjs";
import { createOrgMeshPersistence, runMeshPersistenceSelftest } from "./omega-org/mesh-persistence.mjs";
import { createOrgProvider, startRuntimeHeartbeat } from "./omega-org/provider-runtime.mjs";
import { extractAnswer, extractCode, extractExplicitAnswer, extractPatch, extractSolveProgram, extractTb2ScriptArtifact, looksLikeTb2ScriptArtifact } from "./omega-org/candidate-artifacts.mjs";
import { arcDeterministicCandidates, arcPredictionProgram } from "./omega-org/arc-candidates.mjs";
import { createWorkerExecutor } from "./omega-org/worker-runtime.mjs";
import { createFleetLoop } from "./omega-org/fleet-loop.mjs";
import { createVerifyNode } from "./omega-org/verifier-runtime.mjs";
import { createTaskRuntime } from "./omega-org/task-runtime.mjs";
import { createDelegateRuntime } from "./omega-org/delegate-runtime.mjs";
import { createMatrixMemberTools } from "./omega-org/matrix-member-tools.mjs";
import { createOracleRouter } from "./omega-org/oracle-router.mjs";
import { createToolLibraryRuntime } from "./omega-org/tool-library-runtime.mjs";
import { createCandidateRuntime } from "./omega-org/candidate-runtime.mjs";
import { createCandidatePostprocessRuntime } from "./omega-org/candidate-postprocess-runtime.mjs";
import { createWorkerToolWrappers } from "./omega-org/worker-tool-wrappers.mjs";
import { createDelegateArtifactRuntime } from "./omega-org/delegate-artifact-runtime.mjs";
import { createProducerProofRuntime } from "./omega-org/producer-proof-runtime.mjs";
import { createConsciousnessRuntime } from "./omega-org/consciousness-runtime.mjs";
import { createMatrixGovernanceRuntime } from "./omega-org/matrix-governance-runtime.mjs";
import { createLineageWorkerRuntime } from "./omega-org/lineage-worker-runtime.mjs";
import { createCandidateMemoryRuntime } from "./omega-org/candidate-memory-runtime.mjs";
import { createMemberReliabilityRuntime } from "./omega-org/member-reliability-runtime.mjs";
import { createWorkerResultRuntime } from "./omega-org/worker-result-runtime.mjs";
import { createArcPreflightRuntime } from "./omega-org/arc-preflight-runtime.mjs";
import { createCandidateGatingRuntime } from "./omega-org/candidate-gating-runtime.mjs";
import { createArcPythonRuntime } from "./omega-org/arc-python-runtime.mjs";
import { createSocietyMeshRuntime } from "./omega-org/society-mesh-runtime.mjs";
import { createFailureDistillationRuntime } from "./omega-org/failure-distillation-runtime.mjs";
import { createPostOracleRuntime } from "./omega-org/post-oracle-runtime.mjs";
import { createSweCandidateRuntime } from "./omega-org/swe-candidate-runtime.mjs";
import { createDecompositionRuntime } from "./omega-org/decomposition-runtime.mjs";
import { createFleetQueueRuntime, ownField } from "./omega-org/fleet-queue-runtime.mjs";
import { createEvolutionRuntime } from "./omega-org/evolution-runtime.mjs";
import { createRuntimeSelftests } from "./omega-org/runtime-selftests.mjs";
import { createSpecialistRuntime } from "./omega-org/specialist-runtime.mjs";
import { createTriangulationRuntime } from "./omega-org/triangulation-runtime.mjs";
import { createPlateauDetectorRuntime } from "./omega-org/plateau-detector-runtime.mjs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
// EDITABLE MODULES (C3b 2a follow-up): the modules a self-edit may change, imported only now, after runner-intrinsics.mjs
// froze the intrinsic prototypes, so none of them can redefine a built-in while it is evaluated. (The editable modules the
// trusted modules above import, such as basic-tools.mjs's, are evaluated after the freeze too: import order.)
const { attributionRowsForOutcome } = await import("../components/fitness-attribution.mjs"); // A9: credit each executed grade to the genome(s) that worked it so the matrix can promote-on-proof (restage)
const { buildLineageWorkerPayload, lineageExecutionPolicy, lineageWorkerCwd, lineageWorkerEnv, parseLineageWorkerStdout, shouldDispatchLineageMember } = await import("../components/lineage-execution.mjs"); // dispatch member turns through branch/worktree lineage ABI
const { planSelfHeal } = await import("../components/self-heal.mjs"); // self-heal orchestrator: witness→repair→prune(prune)→synthesize — fires the self-heal organs
const { isMatrixMissionBenchmark, matrixMissionActuationVerdict, matrixMissionFinalizerInstructions, matrixMissionFinalizerPrompt, matrixMissionGoalActuationPolicy, matrixMissionGoalReservedForMatrixLane, matrixMissionLaneForRuntime, matrixMissionMaxTurns, matrixMissionMemberInstructions, matrixMissionSocietyLimits, matrixMissionToolNamesForGoal, renderMatrixSourceAttemptFeedback, selectRunnableActiveGoal, shouldEscalateMatrixNoActuation } = await import("../components/matrix-mission-policy.mjs");
const { findOpenMatrixQuestion } = await import("../components/matrix-escalation-state.mjs");
const { resolveOmegaCoreDist, runtimePathResolutionSummary } = await import("../components/runtime-paths.mjs");
const { createSocietyGenomeRuntime } = await import("./omega-org/society-genome-runtime.mjs");
const require = createRequire(import.meta.url);
const { execFile, execFileSync } = require("node:child_process");
const { promisify } = require("node:util");
const execFileP = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " timed out after " + ms + "ms")), ms);
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

// ── ARG PARSE + MATRIX-AWARE PATHS ──────────────────────────────────────────
// A promoted matrix may run this file from an isolated Git worktree. Imports for
// sibling RSI source files must therefore be relative to this file, while durable
// memory/governance/benchmark ledgers stay canonical and shared across matrices.
const ARGV = process.argv.slice(2);
// The gate's candidate mode (see runner-agent-loads.mjs): set only by canary-sandbox.mjs runCandidateLane for the sandboxed child. Answers and
// ledger rows only: grading, the population repo, worktrees, fleet pids and the operator ctx are not used (see the CTX audit in docs/known-issues.md #84).
const CANDIDATE = isCandidateMode(ARGV);
// Gate-side or population work that spawns eval children, rewrites source or writes the lineage is off for a candidate, whatever the lane variables say.
if (CANDIDATE) Object.assign(process.env, { OMEGA_ORG_GATE_IN_LOOP: "0", OMEGA_ORG_SELF_HEAL: "0", OMEGA_ORG_SELF_REWRITE: "0", OMEGA_ORG_DIRECT_SELF_REWRITE: "0", OMEGA_ORG_DIRECT_SELF_REWRITE_UNSAFE: "0", OMEGA_ORG_PERSIST_FLEET: "0" });
const SMOKE = ARGV.includes("--smoke");
const THIS_FILE = fileURLToPath(import.meta.url);
const RUNS = dirname(THIS_FILE);                         // <repo>/rsi/runtime
const SOURCE_ROOT = resolve(RUNS, "../..");              // <repo> (the omega repo root)
function inferCoreRoot(sourceRoot) {
  const marker = sep + "omega_ctx" + sep;
  const idx = String(sourceRoot || "").indexOf(marker);
  return idx > 0 ? String(sourceRoot).slice(0, idx) : dirname(sourceRoot);
}
function inferLiveRepo(sourceRoot) {
  if (process.env.OMEGA_LIVE_REPO) return process.env.OMEGA_LIVE_REPO;
  const marker = sep + "omega_ctx" + sep;
  if (CANDIDATE) return sourceRoot; // gate-side: the active-matrix gate record in the operator ctx is never read for a candidate
  if (!String(sourceRoot || "").includes(marker)) return sourceRoot;
  try {
    const active = JSON.parse(readFileSync(resolve(inferCoreRoot(sourceRoot), "omega_ctx/rsi-git/active-matrix.json"), "utf8"));
    if (active && active.sourceRepo) return active.sourceRepo;
  } catch {}
  return sourceRoot;
}
const LIVE_REPO = inferLiveRepo(SOURCE_ROOT);
const CORE_ROOT = process.env.OMEGA_CORE_ROOT || inferCoreRoot(LIVE_REPO);
// Candidate mode never names the operator ctx: CTX is a fresh empty per-run directory, so every path derived from it (population repo, worktrees, fleet pids,
// ledgers, the default ARC dir) resolves into nothing, and OMEGA_CTX is ignored. The two agent-side helpers come only from the staged files (below).
const CTX = CANDIDATE ? mkdtempSync(resolve(tmpdir(), "omega-candidate-ctx-")) : (process.env.OMEGA_CTX || resolve(CORE_ROOT, "omega_ctx"));
// Candidate mode writes its run state (brain, run output) under the per-run ctx, never the live tree's rsi/runtime or an operator runs directory.
const CANONICAL_RUNS = CANDIDATE ? resolve(CTX, "canonical-runs") : (process.env.OMEGA_CANONICAL_RUNS || resolve(LIVE_REPO, "rsi/runtime"));
const SMOKE_ROOT = process.env.OMEGA_SMOKE_ROOT || resolve(CTX, "rsi-smoke", "org-" + process.pid);
const RUN_OUTPUT_ROOT = SMOKE ? SMOKE_ROOT : CANONICAL_RUNS;
const BRAIN = process.env.OMEGA_BRAIN_DIR || resolve(RUN_OUTPUT_ROOT, "omega-brain");
const COMPONENTS = process.env.OMEGA_ORG_COMPONENTS_DIR || resolve(SOURCE_ROOT, "rsi/components");
const CORE = resolveOmegaCoreDist({ env: process.env, liveRepo: LIVE_REPO, coreRoot: CORE_ROOT });
// The grading service starts on the first task load (lazily); its base is OMEGA_GRADING_BASE_COMMIT when the promote gate
// pins one, else this source tree's HEAD commit. Every ARC/GAIA/finance task loses its reference fields at load time.
const GRADING = createGradingClient({ env: process.env, sourceRoot: SOURCE_ROOT, ctx: CTX, candidate: CANDIDATE, log: (line) => console.log("[omega-org] " + line) });
const { referenceFreeTask, loadArcTaskFile, referenceStrippingAdapter } = createTaskReferences({ register: (reference, location) => GRADING.register(reference, location) });
const core = await import(CORE);
function sourceLiveCommitForActuation() {
  if (CANDIDATE) return ""; // gate-side: no git against the operator bare repo
  try {
    return String(execFileSync("git", ["--git-dir", resolve(CTX, "rsi-git/bare/omega.git"), "rev-parse", "refs/heads/rsi/source/live"], {
      encoding: "utf8",
      timeout: 30000,
    })).trim();
  } catch { return ""; }
}

// ── SELF-HEAL ORGANS (m1-rsi-local/components) — the 5 wiring-health + self-rewrite organs. ──
//   • self-witness (watcher): READ-ONLY QA — witnesses wiring health from OUTSIDE every store it inspects.
//     Always runs (read-only, no risk). qaHealthCheck mutates nothing.
//   • safe-modify (the GATE): constitutionGuard (no-weakening diff scan, fail-closed) + heldOutVerify +
//     withSnapshot. Its constitutionGuard is THE gate the three modifying organs pass through.
//   • repair / prune / forge (the MODIFYING organs): PRUNE actuates here via planSelfHeal + the reversible inline
//     retire below; scoped REPAIR + source FORGE run through the GATED SOURCE-PATCH lane (the propose_source_patch
//     tool → proposeSourcePatch → the constitution-guarded, git-native promoteSourceCandidate gate in
//     rsi-git-matrix), NEVER an arbitrary inline self-patch. So omega-org imports only the read-only witness here.

// ── GROUNDED @omega/organs LIBRARY (FOUNDATION.md) — the ONE source of truth for the
//    society/benchmark organs. Each is principle + math + thin prompt, ONE deterministic core.
//    The org IMPORTS them (never pastes inline). The law they all obey: no organ sits downstream
//    of its own belief — a verdict is a function of REALITY (execution), routed through a channel
//    decorrelated from the producer, and no organ writes its own success criterion (DPI firewall).
const { acceptanceGate } = await import(COMPONENTS + "/acceptance-gate.mjs");
const { independentVerify, VERDICT, OMEGA_INDEPENDENT_VERIFY_PROTOCOL } = await import(COMPONENTS + "/independent-verify.mjs");
const { refute, refutationHandoff, OMEGA_ADVERSARIAL_REFUTATION_PROTOCOL } = await import(COMPONENTS + "/adversarial-refutation.mjs");
const { triangulate, OMEGA_TRIANGULATE_PROTOCOL } = await import(COMPONENTS + "/triangulate.mjs");
const { planTriangulationRuntime, candidateTriangulationDispatchDecision } = await import(COMPONENTS + "/triangulation-runtime-policy.mjs");
const { spawnSpecialist } = await import(COMPONENTS + "/spawn-specialist.mjs");
const { decomposeTree } = await import(COMPONENTS + "/decompose-tree.mjs"); // organ #9 — explicit verifiable-node decomposer (Gemini-injected; fail-safe to mode:single)
const { buildReasoningFrontier, renderReasoningFrontierPrompt } = await import(COMPONENTS + "/reasoning-frontier.mjs");
const { lineageLedger } = await import(COMPONENTS + "/lineage-ledger.mjs");
const { assessPressure, pressurePolicy } = await import(COMPONENTS + "/pressure-policy.mjs");
const { shouldReuseTerminalOracleVerdict, shouldSkipFinalSinglePassVerification } = await import(COMPONENTS + "/certification-policy.mjs");
let _fatalProcessErrorSeen = false;
function terminateOnFatalProcessError(kind, error) {
  if (_fatalProcessErrorSeen) return;
  _fatalProcessErrorSeen = true;
  const reason = String((error && (error.stack || error.message)) || error).slice(0, 2000);
  try { console.error("[omega-org] FATAL " + kind + ": " + reason); } catch {}
  try { appendOrgAudit({ ts: new Date().toISOString(), kind: "process-fatal", errorKind: kind, reason, team: process.env.TEAM_ID || "0" }); } catch {}
  process.exitCode = 1;
  process.nextTick(() => process.exit(1));
}
process.once("unhandledRejection", (error) => terminateOnFatalProcessError("unhandledRejection", error));
process.once("uncaughtException", (error) => terminateOnFatalProcessError("uncaughtException", error));
// ── SELF-HEAL: the WITNESS always runs (read-only); PRUNE actuates via planSelfHeal + the reversible inline retire.
//    The modifying repair/forge organs run via the GATED SOURCE-PATCH lane (propose_source_patch → proposeSourcePatch
//    → promoteSourceCandidate in rsi-git-matrix), so no inline organ orchestrators are imported here. ──
const { qaHealthCheck } = await import(COMPONENTS + "/self-witness.mjs");
const { inheritanceBase, lineageMemoryDir, lineageReadChain, routeMemoryKey } = await import(COMPONENTS + "/lineage-memory.mjs");
const { buildRepoFileReplacementDiff, buildRepoAnchoredEditDiff } = await import(COMPONENTS + "/source-diff-builder.mjs");
const { renderSourceEditContractContext } = await import(COMPONENTS + "/source-edit-contract-context.mjs");
const { planSourceRepair, renderSourceRepairPrompt } = await import(COMPONENTS + "/source-rejection-repair-planner.mjs");
// ANTI-LEAKAGE: recall transfers GENERIC insight only; strip exact deliverables (code/patches/diffs/grids)
// so a recalled memory can't carry another task's answer into the prompt. Live caller of memory-transfer-filter.
const { generalizeText } = await import(COMPONENTS + "/memory-transfer-filter.mjs");
const { createRuntimeRecallBridge } = await import(COMPONENTS + "/runtime-recall-bridge.mjs");
const { parseBenchmarkSelection, filterBenchmarkLists } = await import(COMPONENTS + "/benchmark-selection.mjs");
const { benchmarkFairQueue, benchmarkFairTieredQueue } = await import(COMPONENTS + "/benchmark-fair-queue.mjs");
const { appendEditPattern, buildEditPatternRecord, loadEditPatterns, renderEditPatternHints } = await import(COMPONENTS + "/source-edit-patterns.mjs");
const { VERIFIER_FABRIC_PROTOCOL, andonShouldStop, travelerComplete } = await import(COMPONENTS + "/verifier-fabric.mjs"); // andon = cross-task regression tripwire (run-rule only)
const ANDON_WINDOW = []; let ANDON_TRIPPED = false; // rolling oracle-verdict window + emit-once latch per run
const { antiThrashPenalty, summarizeEvolutionDriveDecision } = await import(COMPONENTS + "/evolution-drives.mjs"); // E3 anti-thrash drive (default-OFF per owner rule)
const { buildImaginationRuntimePlan, renderImaginationRuntimePrompt, imaginationRuntimeAuditRow } = await import(COMPONENTS + "/imagination-runtime.mjs");
const { proveOrganActivations, summarizeOrganActivationProof } = await import(COMPONENTS + "/organ-activation-proof.mjs");
const { societyOrganCatalog } = await import(COMPONENTS + "/organ-catalog.mjs");
const { buildSocietyGenome, validateSocietyGenome, societyTraceEvent, scoreSocietyGenomeCredit } = await import(COMPONENTS + "/society-genome.mjs");
const { reliabilityScore, shouldRepair, selectToolsForContext } = await import(COMPONENTS + "/tool-lifecycle.mjs"); // D1 oracle-grounded tool repair flagging + dynamic load/unload
const { selectCompoundableTools, TOOL_COMPOUNDING_PROTOCOL } = await import(COMPONENTS + "/tool-compounding.mjs");
const { toolForgeExposurePolicy } = await import(COMPONENTS + "/tool-forge-exposure-policy.mjs");
const { TOOL_CONTEXT_SUITABILITY_PROTOCOL, toolContextSuitability } = await import(COMPONENTS + "/tool-context-suitability.mjs");
const { buildToolUsePressure, renderToolUsePressurePrompt, toolUsePressureAuditRow } = await import(COMPONENTS + "/tool-use-pressure.mjs");
const { buildToolForgePreflight, renderToolForgePreflightPrompt, toolForgePreflightAuditRow, createToolForgePreflightState, observeToolForgePreflightCall, observeToolForgePreflightResult } = await import(COMPONENTS + "/tool-forge-preflight.mjs");
const { buildToolForgeRuntimeWitnessRows } = await import(COMPONENTS + "/tool-forge-runtime-witness.mjs");
const { pruneContext } = await import(COMPONENTS + "/context-pruning.mjs"); // holistic member-prompt token budget vs context-rot (default-ON)
const { appendOmegaDesignContextToInstructions, buildOmegaDesignContext } = await import(COMPONENTS + "/omega-design-context.mjs"); // large architecture/transcript constitution block for member system instructions
// DYNAMIC WORKING MEMORY (anti context-rot, the turn>=20 accumulation lever): per-member-run
// RuntimeContextManager — organized mid-run compaction (anchor + pinned progress summary + recent
// raw turns) + bounded fresh-start on fixation. Distinct layer from pruneContext (turn-0 budget)
// and the rotDetector (per-tool-result signals). Default-ON above a ~21k-token engage gate;
// OMEGA_ORG_CONTEXT_MANAGER=0 kills it (factory returns null; call sites spread {}).
const { createMemberContextManager } = await import(COMPONENTS + "/member-context-manager.mjs");
const { buildDelegateDiscipline, renderDelegateDisciplinePrompt, delegateMissingArtifactFeedback, delegateFinalizerSpec, shouldForceDelegateArtifactFinalizer } = await import(COMPONENTS + "/delegate-discipline.mjs");
const { planDelegateSoftFinalize, isDelegateSoftFinalizeTimeout, renderDelegateSoftFinalizePrompt, buildDelegateSoftFinalizeAudit, delegateSoftFinalizeArtifactOrder } = await import(COMPONENTS + "/delegate-soft-finalize.mjs");
const { runArtifactFinalizer } = await import(COMPONENTS + "/artifact-finalizer.mjs");
const { acceptanceConstraintsForProfile, artifactContractForProfile, taskProfileRuntimeSummary } = await import(COMPONENTS + "/task-profile.mjs");
const { planSocietyWorkboard, buildSocietyWorkboard, appendWorkboardResult, renderSocietyWorkboardPrompt } = await import(COMPONENTS + "/society-workboard.mjs");
const { buildTaskBatchTree, renderTaskBatchTreePrompt, taskBatchTreeStats } = await import(COMPONENTS + "/task-batch-tree.mjs");
const { planTaskCellCapacity, renderTaskCellCapacityPrompt } = await import(COMPONENTS + "/task-cell-capacity.mjs");
const { buildElasticTaskTree, renderElasticTaskTreePrompt, elasticDecompositionForTask } = await import(COMPONENTS + "/elastic-task-tree.mjs");
const { createTaskCellContexts, renderTaskCellContextPrompt } = await import(COMPONENTS + "/task-cell-context.mjs");
const { planSocietyCellCommittee, renderSocietyCellCommitteePrompt } = await import(COMPONENTS + "/society-cell-committee.mjs");
const { cellStaffingDecision } = await import(COMPONENTS + "/cell-staffing-policy.mjs");
const { taskCellArtifactDecision, renderTaskCellArtifactInstruction } = await import(COMPONENTS + "/task-cell-artifact-policy.mjs");
const { taskCellCertificationDecision } = await import(COMPONENTS + "/task-cell-certification-policy.mjs");
const { planTaskCellMeshMessages, summarizeTaskCellMeshPlan } = await import(COMPONENTS + "/task-cell-mesh-protocol.mjs");
const { summarizeTaskCellRoleEvidence } = await import(COMPONENTS + "/task-cell-role-evidence.mjs");
const { buildCandidateAuditSnapshot } = await import(COMPONENTS + "/candidate-audit-snapshot.mjs");
const { classifySwePatchTouchedPaths, isLikelyTb2ScriptArtifact, rankCandidatesForSubmission } = await import(COMPONENTS + "/candidate-submission-quality.mjs");
const { candidatePatchNonvacuity } = await import(COMPONENTS + "/candidate-patch-nonvacuity.mjs");
const { candidateArtifactRepairDecision, candidateArtifactRepairSpec, candidateArtifactEarlyRepairDecision } = await import(COMPONENTS + "/candidate-artifact-repair.mjs");
const { safeTb2ArtifactPath } = await import(COMPONENTS + "/tb2-artifact-paths.mjs");
const { sweToolBackedRepairDecision, renderSweToolBackedRepairPrompt } = await import(COMPONENTS + "/swe-tool-backed-repair.mjs");
const { sweToolBackedArtifactDecision, renderSweToolBackedArtifactPrompt, sweToolBackedArtifactOutcome, sweToolBackedArtifactBudget, createSweToolBackedArtifactProgressState, sweToolBackedArtifactToolPolicy, sweToolBackedArtifactTerminalBlock, recordSweToolBackedArtifactToolCall, summarizeSweToolBackedArtifactProgressState, sweToolBackedArtifactToolResultFailed } = await import(COMPONENTS + "/swe-tool-backed-artifact.mjs");
const { tb2WorkContainerSemanticQuality, tb2WorkContainerSemanticWeak } = await import(COMPONENTS + "/tb2-work-container-quality.mjs");
const { candidatePostprocessDecision, candidateProducerProofPostprocessDecision, candidateProducerProofBackoffDecision } = await import(COMPONENTS + "/candidate-postprocess-policy.mjs");
const { candidateOracleReadiness, candidateReadinessBlockedVerdict, restoredCandidateProducerProofState } = await import(COMPONENTS + "/candidate-oracle-readiness.mjs");
const { readCandidateCheckpointResumeTarget, prioritizeCandidateCheckpointResumeQueue, checkpointResumeBypassDecision, checkpointResumeOracleFirstDecision } = await import(COMPONENTS + "/candidate-checkpoint-resume.mjs");
const { sweProducerProofDemotionDecision } = await import(COMPONENTS + "/swe-producer-proof-demotion.mjs");
const { runOracleBoundary } = await import(COMPONENTS + "/oracle-boundary.mjs");
const { buildPostOracleRepairPlan, renderPostOracleRepairPrompt, postOracleRepairAuditRow } = await import(COMPONENTS + "/post-oracle-repair-plan.mjs");
const { producerProofObligationDecision, producerProofRuntimePlan, producerProofAutoSmokeFirstDecision, producerProofOutcomeDecision, renderProducerProofRetryPrompt, buildTb2AutoSmokeProofCommand, buildTb2AutoSmokeProofCommands, buildSweAutoSmokeProofCommand, summarizeProducerProofToolResult, tb2ProofRoleWorkContainerCandidate } = await import(COMPONENTS + "/producer-proof-obligation.mjs");
const { producerProofDelegateDisciplinePlan, createProducerProofDelegateDisciplineState, observeProducerProofDelegateToolCall, renderProducerProofDelegateDisciplinePrompt, producerProofDelegateDisciplineAuditRow } = await import(COMPONENTS + "/producer-proof-delegate-discipline.mjs");
const { artifactProgressGuardDecision, artifactProgressRotSignal, classifyArtifactProgressTool, workContainerArtifactProof } = await import(COMPONENTS + "/artifact-progress-guard.mjs");
const { planTaskCellSchedule, renderTaskCellSchedulePrompt, planTaskCellExecutionWaves } = await import(COMPONENTS + "/task-cell-scheduler.mjs");
const { taskRotationEnabled, taskAttemptRotationDecision, shouldDeferForCooldown, applyRotationCooldown, rotatingOneWaveEnabled, rotationTimingDefaults, rotationRuntimeGuards, rotationRuntimeFailurePolicy, rotationTaskCellWallMs, rotationMemberTurnCap, taskRotationKey } = await import(COMPONENTS + "/task-rotation-policy.mjs");
const { openTaskAttemptStore } = await import(COMPONENTS + "/task-attempt-store.mjs");
const { createTaskLifecycleOrganAdapters } = await import(COMPONENTS + "/task-lifecycle-organ-adapters.mjs");
const { taskFreshnessRuntimeSummary } = await import(COMPONENTS + "/task-freshness.mjs");
const { HEAVY_RUNTIME_MIN_MS, heavyRuntimeMs, heavyRuntimeTurns, isHeavyRuntimeBenchmark, allowSmallHeavyRuntimeWalls, heavyRuntimeProbeEnabled } = await import(COMPONENTS + "/heavy-runtime-policy.mjs");
const { makeRunAgentBounded: makeRuntimeRunAgentBounded, collectAsyncIterableWithAbort } = await import(COMPONENTS + "/runtime-timebox.mjs");
const { planSocietyImprovementWork } = await import(COMPONENTS + "/society-improvement-organ.mjs");
const { DEFAULT_SOCIETY_MEMBER_ORDER, lineageForMember, parseLineageRosterJson } = await import(COMPONENTS + "/lineage-society.mjs");
const {
  // society spine (kept, already wired right)
  runSocietyTree, createSocietyMeshBus, runAgent, agent, tool, createServiceAccountTokenSource,
  // verified-memory + forge stores
  FileVerifiedTreeMemory, InMemoryVerifiedTreeMemory,
  FileForgedToolStore, InMemoryForgedToolStore,
  // TIER-3 forge sandbox runtime (deps/network/non-JS) — unsafe local execution is explicit double opt-in below.
  LocalSandbox,
  goalKeyOf, inputHashOf, stableKeyHash,
  // The brain files are field-masked as the CLI's society brain masks them
  redactVerifiedTreeDocument, isSensitiveSecretFieldName,
  // INNER per-task RSI loop + entropy termination
  runRsiGoal, entropyFromOutcomes,
  // FORGE MADE REAL
  RuntimeToolForge, createForgeTool, createIterativeCodegenFromProvider, createDiagnoseFromProvider,
  // SELF-HEALING FORGE (admission + health ledger + improve_tool) — admission/tracking + selfHeal all default-ON (Tier-D forge fully on)
  createImproveTool, ToolHealthLedger, FileToolHealthStore, InMemoryToolHealthStore, isEmptyResult, isQuarantinedToolHealthRecord,
  // PARALLEL git-lineage population (lineage DAG now via the grounded lineageLedger component — organ #6)
  createGitBranchStore, createInMemoryBranchStore, evolveBranchPopulation,
  // OUTER self-versioning
  recursivelySelfImprove,
  // (held-out generalisation gate now flows through the verify-by-execution component — organ #1)
  // persistence policy + schema stamping
  recommendPersistence, stampOmegaSchemaVersion,
  // tracing / observe (additive)
  CompositeTraceSink, FileTraceSink, ConsoleTraceSink, InMemoryTraceSink,
  // interim gate for the non-execution oracles (additive)
  createModelAdversarialVerifier,
  // context-rot detector (reliability signal — de-orphaned, wired ADVISORY into the member loop below)
  createContextRotDetector,
} = core;
const runAgentBounded = makeRuntimeRunAgentBounded(runAgent);

const { proposeSourcePatch, recordRejectedSourcePatch } = await import(RUNS + "/rsi-git-matrix.mjs");
// P-POLL ruling 51: the runner's modules have loaded. Freeze the built-in prototypes before it reads a task, evaluates
// a forged tool (tools.json, below) or loads the brain. OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, with a warning.
await hardenRsiEntryPoint({ coreDist: CORE, entry: "omega-org" });
const PY = process.env.OMEGA_PYTHON || "python3";
const ARC_DIR = process.env.OMEGA_ARC_DIR || resolve(CTX, "ARC-AGI-2/data/evaluation");   // ARC-AGI-2 evaluation tasks
const agentCtxPath = (entry) => { // candidate mode: staged helper only, never a fallback into the ctx
  const staged = process.env[entry.env];
  if (staged) return staged;
  if (CANDIDATE) throw new Error("candidate mode: " + entry.file + " is not staged (" + entry.env + " is unset)");
  return resolve(CTX, entry.file);
};
const ARC_EXEC = agentCtxPath(AGENT_CTX_FILES.arcExec);   // isolated subprocess runner for def solve(grid)
const SANDBOX = readFileSync(agentCtxPath(AGENT_CTX_FILES.sandboxPreamble), "utf8");
// sandbox_preamble.py is a convenience restriction layer, not an OS sandbox: Python can
// otherwise reach subprocess, sockets, ctypes, and most host files. Keep host Python off by
// default, require an explicit unsafe double opt-in for research lanes, and never expose it
// to Matrix or container-backed benchmark lanes.
const RUNTIME_SECURITY_POLICY = createRuntimeSecurityPolicy({ smoke: SMOKE, env: process.env });
const HOST_PYTHON_EXECUTION_ON = RUNTIME_SECURITY_POLICY.hostPythonEnabled;
const hostPythonExecutionAllowed = (benchmark) => RUNTIME_SECURITY_POLICY.hostPythonExecutionAllowed(benchmark);
const filterHostPythonTools = (tools, allowed) => RUNTIME_SECURITY_POLICY.filterHostPythonTools(tools, allowed);
const ARC_EXEC_MS = Math.max(1000, Number(process.env.OMEGA_ARC_EXEC_MS || 20000));
const ARC_EXEC_CHILD_SECS = Math.max(1, Number(process.env.OMEGA_ARC_EXEC_CHILD_SECS || Math.max(1, Math.floor(ARC_EXEC_MS / 1000) - 1)));
// Shared exec timeout — the oracle re-runs the SAME solve the member already verified; if the oracle's limit is
// SHORTER, a correct-but-slow solve times out at the oracle and is silently dropped. Keep BOTH equal.
// ── ARC TEST-TIME AUGMENTATION FALLBACK (the +10pt lever) — D4+color augmentation + plurality vote.
//    arcMaxPredict PRODUCES the voted top-2 prediction grids (NO gold read); the ARC oracle below grades them
//    through the SAME verifyByExecution firewall the member candidates pass through (in the grading service). gem is
//    the shared coordinated Gemini budget (back-off on 429). Fail-soft: if either import fails, the fallback is
//    simply skipped (the oracle's member-candidate path is untouched). Default-ON but only FIRES when every
//    member candidate failed; OMEGA_ORG_ARC_TTA=0 disables it.
let arcMaxPredict = null, _arcTtaGem = null;
try {
  ({ arcMaxPredict } = await import(RUNS + "/arc-max.mjs"));
  const { makeAdaptiveGem } = await import(RUNS + "/adaptive-budget.mjs");
  _arcTtaGem = makeAdaptiveGem().gem;
} catch (e) { console.log("[omega-org] ARC test-time-augmentation fallback unavailable (skipped): " + String(e && e.message).slice(0, 90)); }
// DEDICATED population repo for git-as-lineage (NOT the live omega tree — worktree-staleness hazard).
// ── TEAMS: N parallel team processes share the canonical BRAIN (compounding memory + forge), but each gets its
//    OWN git population repo + worktrees (concurrent git on one repo would corrupt). Queue is partitioned by TEAM_ID. ──
const TEAM_ID = Number(process.env.TEAM_ID || 0), NUM_TEAMS = Math.max(1, Number(process.env.NUM_TEAMS || 1));
const TEAM_SFX = NUM_TEAMS > 1 ? "-team" + TEAM_ID : "";
const POP_REPO = resolve(CTX, "omega-org-population-repo" + TEAM_SFX);
const POP_WORKTREES = resolve(CTX, "omega-org-worktrees" + TEAM_SFX);
const SOURCE_LINEAGE_REPO = process.env.OMEGA_ORG_SOURCE_LINEAGE_REPO || resolve(CTX, "omega-org-source-lineage-repo" + TEAM_SFX);
const SOURCE_LINEAGE_LEDGER = BRAIN + "/source-lineage.jsonl";
const TEAM_ROOM_DIR = BRAIN + "/rooms";
const TEAM_ROOMS_ENABLED = process.env.OMEGA_ORG_TEAM_ROOMS !== "0";
mkdirSync(RUN_OUTPUT_ROOT, { recursive: true });
mkdirSync(BRAIN, { recursive: true });
mkdirSync(TEAM_ROOM_DIR, { recursive: true });

async function gitOut(repoDir, args, opts = {}) {
  const { stdout } = await execFileP("git", ["-C", repoDir, "-c", "user.email=omega@local", "-c", "user.name=omega", ...args], {
    timeout: opts.timeout || 120000,
    maxBuffer: opts.maxBuffer || 5e6,
  });
  return String(stdout || "").trim();
}

function safeLineageRef(s) {
  return String(s || "omega-org").replace(/[^a-zA-Z0-9._/-]/g, "-").replace(/-+/g, "-").slice(0, 96);
}

async function ensurePopulationRepo(seedGenome = []) {
  if ((SMOKE && !GIT_LINEAGE_SMOKE) || CANDIDATE) return { mode: "memory", repo: null, branches: 0, commits: 0, head: CURRENT_BRANCH_REF };
  mkdirSync(POP_REPO, { recursive: true });
  let initialized = false;
  try { await gitOut(POP_REPO, ["rev-parse", "--is-inside-work-tree"], { timeout: 30000 }); }
  catch {
    await execFileP("git", ["init", POP_REPO], { timeout: 120000, maxBuffer: 5e6 });
    initialized = true;
  }
  try { await gitOut(POP_REPO, ["config", "user.email", "omega@local"], { timeout: 30000 }); } catch {}
  try { await gitOut(POP_REPO, ["config", "user.name", "omega"], { timeout: 30000 }); } catch {}
  writeFileSync(POP_REPO + "/README.md",
    "# Omega RSI Population Repo\n\n" +
    "Dedicated git lineage store for omega-org forged-tool genomes. This is not the live source tree.\n");
  writeFileSync(POP_REPO + "/genome-seed.json", JSON.stringify(stampOmegaSchemaVersion({
    ts: new Date().toISOString(),
    team: TEAM_ID,
    generation: CURRENT_GENERATION,
    branchRef: CURRENT_BRANCH_REF,
    seedGenome,
  }, { artifactKind: "omega-org-population-seed" }), null, 1));
  await gitOut(POP_REPO, ["add", "README.md", "genome-seed.json"]);
  await gitOut(POP_REPO, ["commit", "--allow-empty", "-m", initialized ? "seed omega population repo" : "refresh omega population seed"]);
  try { await gitOut(POP_REPO, ["branch", "-M", "master"]); } catch {}
  try { await gitOut(POP_REPO, ["show-ref", "--verify", "--quiet", "refs/heads/" + safeLineageRef(CURRENT_BRANCH_REF)], { timeout: 30000 }); }
  catch { CURRENT_BRANCH_REF = "master"; }
  const branches = Number(await gitOut(POP_REPO, ["branch", "--list"]).then((s) => s.split("\n").filter(Boolean).length).catch(() => "0")) || 0;
  const commits = Number(await gitOut(POP_REPO, ["rev-list", "--count", "--all"]).catch(() => "0")) || 0;
  const head = await gitOut(POP_REPO, ["rev-parse", "--short", "HEAD"]).catch(() => "");
  return { mode: "git", repo: POP_REPO, branches, commits, head };
}

const FLEET_PERSIST = !SMOKE && process.env.OMEGA_ORG_PERSIST_FLEET !== "0" && (NUM_TEAMS > 1 || process.env.OMEGA_ORG_PERSIST_FLEET === "1");
const FLEET_IDLE_MS = Math.max(5000, Number(process.env.OMEGA_ORG_IDLE_MS || 30000));
const FLEET_RECALL_PROBE_TASKS = Math.max(0, Number(process.env.OMEGA_ORG_RECALL_PROBE_TASKS || 1));
const FLEET_FRESH_COVERAGE = process.env.OMEGA_ORG_FRESH_COVERAGE !== "0";
const GIT_LINEAGE_SMOKE = SMOKE && process.env.OMEGA_ORG_GIT_LINEAGE_SMOKE === "1";
const SOURCE_PATCH_TOOL_ENABLED = process.env.OMEGA_ORG_SOURCE_PATCH_TOOL !== "0";
const taskArgIdx = ARGV.indexOf("--task");
const TASK_OVERRIDE = taskArgIdx >= 0 ? ARGV[taskArgIdx + 1] : null;

// ── PROVIDER (Gemini-only, HA) ────────────────────────────────────────────────
// In SMOKE mode we use a deterministic stub provider so we can prove the WHOLE chain
// (decompose → >1 member → mesh → oracle EXECUTES → memory → generation) without spend.
const MODEL = "vertex:gemini-3.5-flash";
const { provider, serviceAccount: providerServiceAccount, project: providerProject } = await createOrgProvider({
  smoke: SMOKE,
  candidate: CANDIDATE,
  chatCompletionsProvider: core.ChatCompletionsCompatibleProvider,
  model: MODEL,
  runtimeDir: RUNS,
  env: process.env,
  collectAsyncIterableWithAbort,
  composeAbortSignal,
});

// HEARTBEAT (diagnostic, default-off): logs every 1s; if the gaps blow past ~1s during a run, the EVENT LOOP is
// blocked (sync work) — which would also stall every async Gemini fetch. OMEGA_ORG_HEARTBEAT=1.
startRuntimeHeartbeat({ env: process.env });
// ── ctx primitives + per-benchmark ADAPTERS (gaia/finance/swe/tb2 bridge their real harness: tasks+tools+oracle) ──
let SA = null, getTok = null;
const ENV = Object.fromEntries([
  "BRAVE_SEARCH_API_KEY",
  "OMEGA_VERTEX_PROJECT",
  "GOOGLE_CLOUD_PROJECT",
].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
const ADAPTERS = {};
if (!SMOKE) {
  try { SA = providerServiceAccount; if (!SA) throw new Error("provider did not return an explicit Vertex service account"); getTok = createServiceAccountTokenSource(SA); } catch (e) { console.log("[omega-org] token source unavailable: " + String(e && e.message).slice(0, 80)); }
  // ── SEMANTIC-EMBEDDER KEYSTONE (closes the coordination gap with the embedder agent): publish a REAL Vertex
  //    text-embedding embedder onto globalThis.__OMEGA_BRAIN_EMBEDDER EARLY (before brainMemory is built ~line 1064),
  //    so the durable SQLITE activation backend's relevance term becomes SEMANTIC (cosine over text-embedding-004)
  //    whenever the embedder is reachable. Fail-soft: any throw leaves the global unset → recall stays lexical (the
  //    Jaccard fallback). NOTE (code-grounded 2026-06-25): this global is consumed ONLY by the BRAIN_SQLITE branch —
  //    the default in-memory BrainMemoryBackend uses a SYNCHRONOUS similarity port, and the Vertex embedder is ASYNC,
  //    so the in-memory path CANNOT take it. Thus this is LIVE for SQLITE runs and STAGED (constructed, never consumed,
  //    no network at construction) for the SQLITE-off fleet. Construction does NO network I/O (token minted lazily per
  //    embed call), so publishing it on the fleet is harmless.
  if (getTok && providerProject) {
    try {
      const _vertexEmbedder = core.createVertexEmbedder({
        getToken: getTok,
        project: providerProject,
        onFallback: (reason) => { try { if (process.env.OMEGA_ORG_DEBUG === "1") console.log("[omega-org] semantic embedder FALLBACK (→ lexical): " + String(reason).slice(0, 120)); } catch {} },
      });
      globalThis.__OMEGA_BRAIN_EMBEDDER = _vertexEmbedder;
      if (process.env.OMEGA_ORG_DEBUG === "1") console.log("[omega-org] semantic embedder published (Vertex text-embedding-004 @ " + providerProject + " -> globalThis.__OMEGA_BRAIN_EMBEDDER; consumed by the durable SQLITE backend).");
    } catch (e) { if (process.env.OMEGA_ORG_DEBUG === "1") console.log("[omega-org] semantic embedder NOT published (fail-soft → lexical): " + String(e && e.message).slice(0, 120)); }
  }
}
const ADAPTER_BENCH_FILTER = process.env.OMEGA_ORG_BENCHMARK || "";
const SELECTED_BENCHMARKS = parseBenchmarkSelection(process.env.OMEGA_ORG_SELECTED_BENCHMARKS || "");
function selectedBenchmarkAllows(benchmark) {
  return !SELECTED_BENCHMARKS.length || SELECTED_BENCHMARKS.includes(String(benchmark || "").toLowerCase());
}
const ADAPTER_NAMES = ["gaia", "finance", "swe", "tb2"];
const ADAPTERS_TO_LOAD = ADAPTER_BENCH_FILTER
  ? (ADAPTER_NAMES.includes(ADAPTER_BENCH_FILTER) ? [ADAPTER_BENCH_FILTER] : [])
  : (SELECTED_BENCHMARKS.length ? SELECTED_BENCHMARKS.filter((b) => ADAPTER_NAMES.includes(b)) : ADAPTER_NAMES);
if (ADAPTER_BENCH_FILTER && !ADAPTERS_TO_LOAD.length) console.log("[omega-org] benchmark '" + ADAPTER_BENCH_FILTER + "' uses no external adapter preload.");
else if (!ADAPTER_BENCH_FILTER && SELECTED_BENCHMARKS.length) console.log("[omega-org] selected benchmark preload: " + SELECTED_BENCHMARKS.join(",") + " -> adapters " + (ADAPTERS_TO_LOAD.join(",") || "(none)"));
for (const b of ADAPTERS_TO_LOAD) {
  try {
    ADAPTERS[b] = referenceStrippingAdapter(await import(RUNS + "/" + b + "-adapter.mjs"));   // load() → reference-free tasks
    console.log("[omega-org] adapter " + b + " loaded (" + ((ADAPTERS[b].load() || []).length) + " tasks).");
  } catch (e) {
    console.log("[omega-org] adapter " + b + " load FAILED: " + String(e && e.message).slice(0, 90));
  }
}

// ── SHARED BRAIN: verified-memory + forged-tool stores (persist + compound) ───
// SMOKE uses in-memory substitutes so plumbing proofs never write to the durable omega-brain.
// The CLI's society brain shares these files through OMEGA_BRAIN_DIR (packages/cli/src/society/brain-dir.ts),
// so the fleet opens and writes them with the credential values this process's environment holds (credential-named
// variables, 8+ characters, raw and trimmed). Core masks content only (output, evidence, code, answer, patch, subgoals),
// never its identities or receipts, and marks a record whose content changed `sanitized` so it is never replayed as
// verified. The form is canonical: masking what is already masked changes nothing, so the fleet's merges still match.
const brainSecretValues = () => Object.entries(process.env).flatMap(([name, value]) =>
  typeof value === "string" && isSensitiveSecretFieldName(name) ? [value, value.trim()].filter((form) => form.length >= 8) : []);
const BRAIN_REDACTION = Object.freeze({ redactValues: Object.freeze(brainSecretValues()), contentFields: Object.freeze(["output", "evidence", "code", "answer", "patch"]) });
const verifiedMemory = SMOKE ? new InMemoryVerifiedTreeMemory() : new FileVerifiedTreeMemory(BRAIN + "/verified-tree.json", undefined, BRAIN_REDACTION);
const forgeStore = SMOKE ? new InMemoryForgedToolStore() : new FileForgedToolStore(BRAIN + "/forged-org-tools.json");
// SELF-HEALING FORGE health ledger (Part 2): per-tool runtime health (calls/empty/error/empty_result_consumed),
// its OWN file (separate from forged-org-tools.json), persisted + compounding across runs. SMOKE uses an in-memory
// twin so plumbing proofs never touch the durable brain (mirrors forgeStore). Independent of the ARC oracle's
// successes/failures. Wired into the forge (health:) + fed the empty_result_consumed context-rot signal below.
const toolHealth = SMOKE ? new ToolHealthLedger(new InMemoryToolHealthStore()) : new ToolHealthLedger(new FileToolHealthStore(BRAIN + "/forged-tool-health.json"));
// ── DURABLE SHARED FAILURE MEMORY (the SYMMETRIC TWIN of the verified-WIN memory above). ────────────────────────
// SAMSKARA: every action — success AND failure — leaves an imprint the society carries forward. POPPER ASYMMETRY:
// a recorded FAILURE prunes a whole region of hypothesis space (a dead-end the society can stop re-walking), which
// is more informative per bit than a success. We REUSE the proven FileVerifiedTreeMemory machinery (NOT a new
// mechanism): a SECOND tree keyed by the SAME (goalKeyOf(benchmark:id), taskInputHash(task)) the wins use. The
// per-task record's `output` holds a LIST of distinct failed approaches [{approachHash, approach, reason, count}]
// so repeated dead-ends RAISE SALIENCE (count++) instead of bloating, while recallVerified's exact 2-part Map.get
// still hits. SMOKE uses the in-memory twin so plumbing proofs never touch the durable brain (mirrors line 145).
// --failmem-selftest proves the DISK write + read-back + dedup + inject HERMETICALLY (File-backed twin at a /tmp
// path, the REAL merge wrapper installed), without Gemini spend and without touching the durable brain. The live
// fleet always uses BRAIN/failed-tree.json. (OMEGA_FAILMEM_FILE points the twin at the /tmp path for the self-test.)
const FAILMEM_SELFTEST = ARGV.includes("--failmem-selftest");
const FAILMEM_DURABLE = FAILMEM_SELFTEST || process.env.OMEGA_FAILMEM_DURABLE === "1"; // force the File twin (e.g. to observe a live --smoke task write to a /tmp failed-tree)
// The hermetic --failmem-selftest must NEVER pollute the durable brain: when no explicit override is set it
// defaults to a /tmp twin (the live fleet still uses BRAIN/failed-tree.json).
const FAILMEM_FILE = process.env.OMEGA_FAILMEM_FILE || (FAILMEM_SELFTEST ? resolve(CTX, "failmem-selftest.json") : (BRAIN + "/failed-tree.json"));
const failedMemory = (SMOKE && !FAILMEM_DURABLE) ? new InMemoryVerifiedTreeMemory() : new FileVerifiedTreeMemory(FAILMEM_FILE, undefined, BRAIN_REDACTION);
// ── DECOMPOSITION TREE memory (wiring the deep LINKED-memory tree). The society's decompose-tree organ (#9) already
// computes a goal→subgoals split on every task, but it was only cached in-memory (DECOMP_CACHE) and NEVER persisted —
// so verified-tree.json held 266 wins but 0 decompositions. We persist the splits in a SEPARATE file (NOT
// verified-tree.json) so a decomposition write can NEVER clobber the wins array under 70-team concurrency
// (FileVerifiedTreeMemory.write rewrites the WHOLE doc from a re-read snapshot — a TOCTOU window that must not touch
// the wins). saveDecomposition bumps successCount when the same split recurs → the tree records which decompositions
// actually lead to wins. Mirrors the failedMemory pattern above (a second tree at its own file).
const decompMemory = SMOKE ? new InMemoryVerifiedTreeMemory() : new FileVerifiedTreeMemory(BRAIN + "/decompositions-tree.json", undefined, BRAIN_REDACTION);

function withBrainFileLock(name, fn) {
  const lockDir = BRAIN + "/." + name + ".lock";
  return withSyncFileLock(lockDir, fn, {
    timeoutMs: Math.max(1000, Number(process.env.OMEGA_BRAIN_LOCK_TIMEOUT_MS || 120000)),
    staleMs: Math.max(60000, Number(process.env.OMEGA_BRAIN_LOCK_STALE_MS || 600000)),
  });
}
function readTreeDoc(file) {
  try {
    const doc = JSON.parse(readFileSync(file, "utf8"));
    return {
      verified: Array.isArray(doc && doc.verified) ? doc.verified : [],
      decompositions: Array.isArray(doc && doc.decompositions) ? doc.decompositions : [],
    };
  } catch { return { verified: [], decompositions: [] }; }
}
function writeTreeDoc(file, doc) {
  mkdirSync(BRAIN, { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now();
  writeFileSync(tmp, JSON.stringify(redactVerifiedTreeDocument(doc, BRAIN_REDACTION.redactValues, BRAIN_REDACTION.contentFields), null, 1));
  renameSync(tmp, file);
}
const treeRecordKey = (r) => String(r && r.goalKey || "") + ":" + String(r && r.inputHash || "");

// ── COMPOUNDING PERSISTENCE: the brain only ACCUMULATES, never race-loses. The Core stores OVERWRITE on save, so
//    with N concurrent team-processes a save could drop another team's just-forged tool / just-verified win.
//    Wrap save with MERGE-ON-WRITE (re-read the file, union, write) → every team's learning compounds, nothing lost
//    unless explicitly deleted. The agents learn over time because the brain is shared + monotonic. ──
if (!SMOKE) {
  const _fsave = forgeStore.save.bind(forgeStore);
  // FORGE ADMISSION FIREWALL (genome hygiene): reject tools that read SECRETS (process.env/globals/memory — JS forge
  // tools bypass the python secret-sandbox so this is a real exfiltration path) or are trivial JUNK (add_two_numbers,
  // return_hello, get_environment_*). Applied on BOTH existing records (PRUNES the store) and incoming (BLOCKS new) at
  // the single save choke point → secret-readers can never persist OR re-forge. Targeted regexes; legit ARC/file/math
  // tools (rotate_grid, read_file, calculate_*) are untouched. The auto-prune only catches LOW-HEALTH tools; these
  // "work" so they slipped through — this is the durable gate that the admission gate was missing.
  const _SECRET_CODE = /process\.env|process\.memoryUsage|process\.binding|globalThis|Reflect\.ownKeys|connect\.json|hf_[a-zA-Z]{6}|child_process|\.omega\b/i;
  const _JUNK_NAME = /^(add|sum|subtract|multiply|divide)_(two|three)_|^return_(a_)?(constant|hello|fixed|an_array)|hello_world|^print_hello|^get_(environment_variable|process_|node_memory|all_keys|list_of_global)|^obfuscate/i;
  const _ADMIT_SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array"]);
  const _schemaNodeBad = (node) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return true;
    if (typeof node.type === "string" && !_ADMIT_SCHEMA_TYPES.has(node.type.toLowerCase())) return true;
    if (Array.isArray(node.type)) return true;
    if (node.type === "array" && "items" in node && (!node.items || typeof node.items !== "object" || Array.isArray(node.items))) return true;
    if (node.properties !== undefined && _schemaPropsBad(node.properties)) return true;
    if (node.items !== undefined && node.items && typeof node.items === "object" && !Array.isArray(node.items) && _schemaNodeBad(node.items)) return true;
    return false;
  };
  const _schemaPropsBad = (props) => {
    if (!props || typeof props !== "object" || Array.isArray(props)) return true;
    const wrapped = props.properties && typeof props.properties === "object" && !Array.isArray(props.properties)
      && (props.type === "object" || Array.isArray(props.required) || ("$schema" in props) || ("additionalProperties" in props));
    const map = wrapped ? props.properties : props;
    for (const v of Object.values(map)) if (_schemaNodeBad(v)) return true;
    return false;
  };
  const _isBadForge = (r) => {
    if (!r || !r.name) return true;
    try {
      return _SECRET_CODE.test(JSON.stringify(r)) || _JUNK_NAME.test(String(r.name)) || ("inputSchemaProperties" in r && _schemaPropsBad(r.inputSchemaProperties));
    } catch { return false; }
  };
  globalThis.__omegaForgeFirewall = _isBadForge; // exposed so a verify harness can exercise the exact gate
  forgeStore.save = (records) => { try { const byName = new Map(); try { for (const r of forgeStore.load()) if (r && r.name && !_isBadForge(r)) byName.set(r.name, r); } catch {} for (const r of (records || [])) if (r && r.name && !_isBadForge(r)) byName.set(r.name, r); _fsave([...byName.values()]); } catch {} }; // swallow the 13-team rename race (ENOENT) — never crash a member; eventually-consistent
  // SANITIZE forged-tool schemas on load: a forge may set inputSchemaProperties to a FULL JSON Schema ({type,properties,
  // required:[...]}) instead of just the properties map → the compiled schema gets properties.required = [...] (an array),
  // which Gemini rejects with 400, POISONING every request that carries the tool (1598 crashes from ONE bad forge).
  // Unwrap it so a single malformed forge can never crash the fleet. Durable: catches future bad forges too.
  // RECURSIVE, ROBUST sanitizer. A forged tool's inputSchemaProperties is a PROPERTIES MAP ({paramName: schemaNode}),
  // but a sloppy forge may store a FULL JSON-Schema WRAPPER ({type:'object',properties:{...},required:[...]}) there
  // instead — and at ANY depth a schemaNode may carry an invalid JSON-Schema 'type' (e.g. type:'any', which Gemini
  // rejects 400 INVALID_ARGUMENT → poisons every request carrying the tool). We walk the WHOLE tree:
  //   • _sanSchemaNode(node)  — sanitize ONE schema node: restrict 'type' to Gemini's valid set
  //       (string|number|integer|boolean|object|array, case-insensitive → dropped to no-type otherwise, incl. 'any');
  //       strip $schema; recurse into .properties (a props-map) and array .items / .items.properties; and GUARANTEE
  //       an array node carries a valid 'items' (ADD items:{type:'string'} when missing — Gemini 400s an array w/o it).
  //       Keeps every valid field.
  //   • _sanISP(map)          — sanitize a PROPERTIES MAP: first UNWRAP a full-schema wrapper down to its .properties
  //       (only when type==='object' string AND a real .properties object), then sanitize EACH property value as a
  //       schema node. CRITICAL: we never strip a key just because it is named 'type'/'required'/'$schema' at the
  //       map level — those are legitimate PARAM names; level-conflation here is the old non-recursive bug.
  // Both are null-safe + idempotent (a second pass over already-clean schema is a no-op).
  // Gemini/Vertex function-declaration schema accepts ONLY these JSON-Schema scalar types (case-insensitive).
  // Anything else (type:'any', 'null', 'float', a non-string, etc.) → 400 INVALID_ARGUMENT → poisons the request.
  const _VALID_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array"]);
  const _sanSchemaNode = (node) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return node;
    const out = {};
    let hasItems = false;                                              // whether a valid items object was carried through
    for (const [k, v] of Object.entries(node)) {
      if (k === "$schema") continue;                                   // strip JSON-Schema meta Gemini rejects
      if (k === "type") {                                              // normalize/validate type to Gemini's allowed set
        const t = typeof v === "string" ? v.toLowerCase() : null;
        if (t && _VALID_TYPES.has(t)) out.type = t;                    // canonicalize to lowercase valid type
        continue;                                                      // drop type:'any'/empty/non-string/unknown → no-type (object-ish)
      }
      if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) { out.properties = _sanProps(v); continue; }
      if (k === "items") {                                            // array element schema (incl. items.properties.*)
        if (Array.isArray(v)) { out.items = v.map(_sanSchemaNode); hasItems = out.items.length > 0; }
        else if (v && typeof v === "object") { out.items = _sanSchemaNode(v); hasItems = true; }
        // a non-object/empty items is invalid → dropped, hasItems stays false so the array rule below repairs it
        continue;
      }
      out[k] = v;                                                      // keep every other valid field as-is
    }
    // Gemini REJECTS an array schema that lacks a valid 'items' object ('...items: missing field' 400). If this node
    // is an array (or already carries a properties-less items expectation) without valid items, ADD a safe permissive
    // default so a sloppy forge can never crash the fleet. Idempotent: a clean array already has hasItems=true.
    if (out.type === "array" && !hasItems) out.items = { type: "string" };
    return out;
  };
  // sanitize a PROPERTIES MAP: each value is a schema node (param schema). Keys are arbitrary param NAMES — never dropped.
  const _sanProps = (map) => {
    if (!map || typeof map !== "object" || Array.isArray(map)) return map;
    const out = {};
    for (const [k, v] of Object.entries(map)) {
      const node = _sanSchemaNode(v);
      // CATCH-ALL (fleet-poison guard): a property VALUE in a props-map MUST be a schema OBJECT. A non-object value —
      // e.g. a stray `required:[array]` that leaked in because a forge wrote a full-schema wrapper WITHOUT a `type` key —
      // makes Vertex reject `properties.<k> must be a boolean or an object` (400) and that poisons EVERY tool-bearing
      // request across ALL members/benchmarks (one bad forged tool silently zeroes tool use fleet-wide). Drop it.
      if (node && typeof node === "object" && !Array.isArray(node)) out[k] = node;
    }
    return out;
  };
  const _sanISP = (isp) => {
    if (!isp || typeof isp !== "object" || Array.isArray(isp)) return isp;
    // UNWRAP a full-schema wrapper stored where a properties-map was expected, then treat as a props-map. A sloppy forge
    // may write the wrapper WITHOUT a top-level `type:'object'` (just {properties, required:[...]}). Detect the wrapper by
    // a real `.properties` object PLUS any wrapper-signal (type:object / required-array / $schema / additionalProperties)
    // and unwrap to `.properties` ONLY — so a sibling `required:[array]` is DISCARDED, not mis-read as a param named
    // "required" whose array value survives _sanSchemaNode → `properties.required=[array]` → Vertex 400 poisons the fleet.
    const _wrap = isp.properties && typeof isp.properties === "object" && !Array.isArray(isp.properties)
      && (isp.type === "object" || Array.isArray(isp.required) || ("$schema" in isp) || ("additionalProperties" in isp));
    if (_wrap) return _sanProps(isp.properties);
    return _sanProps(isp);
  };
  const _fload = forgeStore.load.bind(forgeStore);
  forgeStore.load = () => { try { return _fload().map((r) => (r && r.inputSchemaProperties ? { ...r, inputSchemaProperties: _sanISP(r.inputSchemaProperties) } : r)); } catch { try { return _fload(); } catch { return []; } } };
  // LIVE-PATH sanitizer for forge.registeredTools(): compileForgedToolDefinition wraps a record into a COMPILED tool
  // whose schema is `inputSchema: { type:'object', properties: record.inputSchemaProperties }`. A LIVE-forged tool
  // (registered into the forge registry THIS run via forge()) NEVER passes through forgeStore.load above, so its bad
  // schema reaches Gemini unsanitized. _sanLiveForgedTool returns a SHALLOW COPY (never mutates the shared registry
  // ref) with inputSchema.properties run through the recursive _sanISP (which also unwraps a double-wrapped props).
  globalThis.__omegaSanLiveForgedTool = (t) => {
    try {
      if (!t || typeof t !== "object") return t;
      const props = t.inputSchema && t.inputSchema.properties;
      if (!props || typeof props !== "object") return t;
      return { ...t, inputSchema: { ...t.inputSchema, type: "object", properties: _sanISP(props) } };
    } catch { return t; }
  };
  if (typeof verifiedMemory.saveVerified === "function") {
    const _vsave = verifiedMemory.saveVerified.bind(verifiedMemory);
    const _vrecall = typeof verifiedMemory.recallVerified === "function" ? verifiedMemory.recallVerified.bind(verifiedMemory) : null;
    const _vfile = BRAIN + "/verified-tree.json";
    const _winLog = BRAIN + "/verified-wins.jsonl";
    verifiedMemory.saveVerified = (e) => {
      try {
        if (!e || !e.goalKey || !e.inputHash) return _vsave(e); e = core.redactVerifiedRecord(e, BRAIN_REDACTION.redactValues, BRAIN_REDACTION.contentFields);
        // P32 NEVER-LOSE-A-WIN: append the win to a durable jsonl FIRST. appendFileSync is atomic (O_APPEND) and
        // lock-free, so it can NEVER clobber another team's concurrent win — unlike the whole-file tree rewrite,
        // whose lock could (rarely) be stale-broken mid-write. reconcileWinLog() folds any tree-missing win back in.
        try { appendFileSync(_winLog, JSON.stringify(e) + "\n"); } catch {}
        return withBrainFileLock("verified-tree", () => {
          const doc = readTreeDoc(_vfile);
          const byKey = new Map();
          for (const r of doc.verified) if (r && r.goalKey && r.inputHash) byKey.set(treeRecordKey(r), r);
          const k = treeRecordKey(e);
          const prior = byKey.get(k);
          byKey.set(k, mergeVerifiedWinner(prior, e));
          doc.verified = [...byKey.values()];
          writeTreeDoc(_vfile, doc);
        });
      } catch {
        try { return _vsave(e); } catch {}
      }
    };
    // P32 reconcile: fold any win that's in the durable append-log but MISSING from the tree (a past race-loss) back
    // into the tree. Idempotent, lock-guarded, fail-soft. Runs once at startup so historical lost passes self-heal.
    verifiedMemory.reconcileWinLog = () => {
      try {
        if (!existsSync(_winLog)) return 0;
        const wins = readFileSync(_winLog, "utf8").split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((w) => w && w.goalKey && w.inputHash);
        if (!wins.length) return 0;
        let recovered = 0;
        withBrainFileLock("verified-tree", () => {
          const doc = readTreeDoc(_vfile);
          const byKey = new Map();
          for (const r of doc.verified) if (r && r.goalKey && r.inputHash) byKey.set(treeRecordKey(r), r);
          for (const w of wins) { const k = treeRecordKey(w); if (!byKey.has(k)) { byKey.set(k, w); recovered++; } }
          if (recovered) { doc.verified = [...byKey.values()]; writeTreeDoc(_vfile, doc); }
        });
        return recovered;
      } catch { return 0; }
    };
    // recallVerified in the core bumps hits by writing the whole JSON document. In a 60-process fleet that write can
    // race with a concurrent win-save and drop records. Recall is advisory here, so make it non-mutating.
    if (_vrecall) verifiedMemory.recallVerified = (goalKey, inputHash) => {
      try {
        const rec = readTreeDoc(_vfile).verified.find((r) => r && r.goalKey === goalKey && r.inputHash === inputHash);
        return rec ? core.redactVerifiedRecord({ ...rec, hits: (rec.hits || 0) + 1 }, BRAIN_REDACTION.redactValues, BRAIN_REDACTION.contentFields) : undefined;
      } catch { return _vrecall(goalKey, inputHash); }
    };
    // P32: at startup, self-heal any past race-lost wins from the durable append-log into the tree.
    try { const _rec = verifiedMemory.reconcileWinLog(); if (_rec && !SMOKE) console.log("[omega-org] P32 reconcile: recovered " + _rec + " race-lost win(s) from the durable win-log into verified-tree."); } catch {}
  }
}
// FAILURE memory MERGE-ON-WRITE — modeled on the FORGE store union (line ~155), NOT the verified-memory wrapper
// above. The wins overwrite ONE key (one win per task), so a re-read-then-overwrite is enough. But a FAILURE
// record is a LIST of approaches that 13 teams append to CONCURRENTLY — a plain overwrite is last-writer-wins and
// would clobber another team's just-recorded dead-end. So we re-read the CURRENT on-disk record for this key and
// UNION its approach-list with the incoming one BY approachHash (sum counts, keep the latest execution reason),
// then save the merged record. Result: cross-team merge + dedupe + salience in one place. ENOENT/race swallowed.
// Installed for the live fleet AND the hermetic --failmem-selftest (which exercises the real File-backed twin).
if ((!SMOKE || FAILMEM_DURABLE) && typeof failedMemory.saveVerified === "function") {
  const _ffsave = failedMemory.saveVerified.bind(failedMemory);
  failedMemory.saveVerified = (e) => {
    try { return withBrainFileLock("failed-tree", () => {
      const incoming = Array.isArray(e && e.output) ? e.output : [];
      let prior = [];
      try { const cur = failedMemory.recallVerified(e.goalKey, e.inputHash); if (cur && Array.isArray(cur.output)) prior = cur.output; } catch {}
      const byHash = new Map();
      for (const a of [...prior, ...incoming]) {
        if (!a || !a.approachHash) continue;
        const ex0 = byHash.get(a.approachHash);
        if (ex0) byHash.set(a.approachHash, { ...ex0, count: (ex0.count || 1) + (a.count || 1), reason: a.reason || ex0.reason }); // dead-end re-walked → salience up
        else byHash.set(a.approachHash, { ...a, count: a.count || 1 });
      }
      return _ffsave({ ...e, output: [...byHash.values()] });
    }); } catch { try { return _ffsave(e); } catch {} }
  };
}
if (!SMOKE && typeof decompMemory.saveDecomposition === "function") {
  const _dsave = decompMemory.saveDecomposition.bind(decompMemory);
  const _dfile = BRAIN + "/decompositions-tree.json";
  decompMemory.saveDecomposition = (goalKey, subgoals) => {
    try { return withBrainFileLock("decompositions-tree", () => {
      const projected = core.redactSubgoals((Array.isArray(subgoals) ? subgoals : []).map(String).filter(Boolean), BRAIN_REDACTION.redactValues); const clean = projected.subgoals;
      if (!goalKey || !clean.length) return;
      const doc = redactVerifiedTreeDocument(readTreeDoc(_dfile), BRAIN_REDACTION.redactValues, BRAIN_REDACTION.contentFields);
      const byKey = new Map();
      for (const d of doc.decompositions) if (d && d.goalKey) byKey.set(d.goalKey, d);
      const prior = byKey.get(goalKey);
      const same = prior && Array.isArray(prior.subgoals) && prior.subgoals.length === clean.length && prior.subgoals.every((s, i) => s === clean[i]);
      byKey.set(goalKey, { goalKey, subgoals: clean, successCount: same ? (Number(prior.successCount || 1) + 1) : 1, updatedAt: new Date().toISOString(), ...(projected.sanitized || (same && ownField(prior, "sanitized") === true) ? { sanitized: true } : {}) });
      doc.decompositions = [...byKey.values()];
      writeTreeDoc(_dfile, doc);
    }); } catch { try { return _dsave(goalKey, subgoals); } catch {} }
  };
}
// ── SHARED TOOL LIBRARY: rehydrate the m1 forged tools (omega-brain/tools.json) ONCE — available to ALL members of
//    ALL benchmarks (not just gaia). The society reuses everything it ever built. (forge.registeredTools() is
//    already global per member; this adds the durable m1 library — mostly research/data tools — on top.) ──
async function _withTimeout(label, ms, fn, onTimeout) {
  let timer = null;
  const inner = Promise.resolve().then(fn);
  inner.catch(() => {});
  try {
    return await Promise.race([
      inner,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { if (typeof onTimeout === "function") onTimeout(); } catch {}
          reject(new Error(label + " timeout"));
        }, Math.max(1, Number(ms) || 1));
        try { timer.unref && timer.unref(); } catch {}
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
function composeAbortSignal(a, b) {
  try { if (a && b && AbortSignal.any) return AbortSignal.any([a, b]); } catch {}
  return a || b;
}
async function runProviderGenerateBounded(label, ms, request = {}) {
  if (!provider || typeof provider.generate !== "function") throw new Error(label + " provider.generate unavailable");
  const ac = new AbortController();
  const parent = request && request.signal;
  const abortFromParent = () => { try { ac.abort(parent && parent.reason ? parent.reason : new Error(label + " parent aborted")); } catch {} };
  if (parent) {
    if (parent.aborted) abortFromParent();
    else try { parent.addEventListener("abort", abortFromParent, { once: true }); } catch {}
  }
  try {
    const p = provider.generate({ ...request, signal: composeAbortSignal(parent, ac.signal) });
    p.catch(() => {});
    return await _withTimeout(label, ms, () => p, () => {
      try { ac.abort(new Error(label + " timeout")); } catch {}
    });
  } finally {
    if (parent) try { parent.removeEventListener("abort", abortFromParent); } catch {}
    try { ac.abort(); } catch {}
  }
}
// Local env-flag reader (2026-07-03 hotfix): the two smoke-wall helpers below referenced
// envFlag, which exists in heavy-runtime-policy/task-rotation-policy but was never defined in
// THIS module — any call crashed the worker (live FATAL at activeLeaseMs→heavyRuntimeBudgetMs).
function envFlag(env, key, fallback = false) {
  const raw = env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}
function heavyRuntimeWallMs(env = process.env) {
  const isSmoke = envFlag(env, "OMEGA_ORG_SMOKE", false) || envFlag(env, "OMEGA_SMOKE", false);
  let computed = heavyRuntimeMs(env.OMEGA_ORG_HEAVY_WALL_MS, { benchmark: "swe", env, fallback: HEAVY_RUNTIME_MIN_MS });
  if (allowSmallHeavyRuntimeWalls(env) && !heavyRuntimeProbeEnabled(env) && !isSmoke && computed >= 10000 && computed < 900000) {
    computed = 900000;
  }
  return computed;
}
function heavyRuntimeBudgetMs(env = process.env) {
  const isSmoke = envFlag(env, "OMEGA_ORG_SMOKE", false) || envFlag(env, "OMEGA_SMOKE", false);
  let computed = heavyRuntimeMs(env.OMEGA_ORG_HEAVY_BUDGET_MS, { benchmark: "swe", env, fallback: HEAVY_RUNTIME_MIN_MS });
  if (allowSmallHeavyRuntimeWalls(env) && !heavyRuntimeProbeEnabled(env) && !isSmoke && computed >= 10000 && computed < 900000) {
    computed = 900000;
  }
  return computed;
}
function nestedAgentMs(bench, lightDefault = 120000, heavyDefault = HEAVY_RUNTIME_MIN_MS) {
  const heavy = isHeavyRuntimeBenchmark(bench);
  const envKey = heavy ? "OMEGA_ORG_HEAVY_NESTED_AGENT_MS" : "OMEGA_ORG_NESTED_AGENT_MS";
  const fallback = heavy ? Math.max(Number(heavyDefault) || 0, heavyRuntimeWallMs()) : lightDefault;
  const raw = Number(process.env[envKey] || fallback);
  return heavy ? heavyRuntimeMs(raw, { benchmark: bench, env: process.env, fallback }) : Math.max(10000, raw);
}
function nestedAgentMaxTurns(bench, lightCap = 200) {
  if (isHeavyRuntimeBenchmark(bench)) return heavyRuntimeTurns(process.env.OMEGA_ORG_HEAVY_AGENT_MAXTURNS || MAXTURNS || 1000, { benchmark: bench, env: process.env, fallback: 1000 });
  return Math.max(1, Math.min(MAXTURNS, Number(lightCap) || 200));
}
function envNumber(keys, fallback) {
  for (const key of Array.isArray(keys) ? keys : [keys]) {
    const raw = process.env[key];
    if (raw != null && raw !== "") {
      const n = Number(raw);
      if (Number.isFinite(n)) return n;
    }
  }
  return fallback;
}
function capSpecialistWindow(bench, ms, capKeys, fallbackCap, floor = 1) {
  const rawMs = Math.max(floor, Number(ms) || 0);
  if (envFlag(process.env, "OMEGA_ORG_ALLOW_LONG_SPECIALIST", false)) return rawMs;
  const cap = Math.max(floor, envNumber(capKeys, fallbackCap));
  return Math.min(rawMs, cap);
}
function specialistAgentMs(bench) {
  const heavy = isHeavyRuntimeBenchmark(bench);
  if (process.env.OMEGA_ORG_SPECIALIST_MS != null && process.env.OMEGA_ORG_SPECIALIST_MS !== "") {
    return capSpecialistWindow(bench, envNumber("OMEGA_ORG_SPECIALIST_MS", heavy ? 120000 : 90000), heavy ? ["OMEGA_ORG_HEAVY_SPECIALIST_MAX_MS", "OMEGA_ORG_SPECIALIST_MAX_MS"] : ["OMEGA_ORG_LIGHT_SPECIALIST_MAX_MS", "OMEGA_ORG_SPECIALIST_MAX_MS"], heavy ? 120000 : 90000, 30000);
  }
  return heavy
    ? Math.max(30000, envNumber(["OMEGA_ORG_HEAVY_SPECIALIST_MS", "OMEGA_ORG_SPECIALIST_AUTO_MS"], 120000))
    : Math.max(30000, envNumber(["OMEGA_ORG_LIGHT_SPECIALIST_MS", "OMEGA_ORG_SPECIALIST_AUTO_MS"], 90000));
}
function specialistAuthorMs(bench) {
  const heavy = isHeavyRuntimeBenchmark(bench);
  const ms = heavy
    ? envNumber(["OMEGA_ORG_HEAVY_SPECIALIST_AUTHOR_MS", "OMEGA_ORG_SPECIALIST_AUTHOR_MS"], 45000)
    : envNumber(["OMEGA_ORG_LIGHT_SPECIALIST_AUTHOR_MS", "OMEGA_ORG_SPECIALIST_AUTHOR_MS"], 30000);
  return capSpecialistWindow(bench, ms, heavy ? ["OMEGA_ORG_HEAVY_SPECIALIST_AUTHOR_MAX_MS", "OMEGA_ORG_SPECIALIST_AUTHOR_MAX_MS"] : ["OMEGA_ORG_LIGHT_SPECIALIST_AUTHOR_MAX_MS", "OMEGA_ORG_SPECIALIST_AUTHOR_MAX_MS"], heavy ? 45000 : 30000, 5000);
}
function specialistToolMs(bench, agentMs) {
  const heavy = isHeavyRuntimeBenchmark(bench);
  if (process.env.OMEGA_ORG_SPECIALIST_TOOL_MS != null && process.env.OMEGA_ORG_SPECIALIST_TOOL_MS !== "") {
    return capSpecialistWindow(bench, envNumber("OMEGA_ORG_SPECIALIST_TOOL_MS", heavy ? 180000 : 120000), heavy ? ["OMEGA_ORG_HEAVY_SPECIALIST_TOOL_MAX_MS", "OMEGA_ORG_SPECIALIST_TOOL_MAX_MS"] : ["OMEGA_ORG_LIGHT_SPECIALIST_TOOL_MAX_MS", "OMEGA_ORG_SPECIALIST_TOOL_MAX_MS"], heavy ? 180000 : 120000, 30000);
  }
  return heavy
    ? Math.max(30000, envNumber("OMEGA_ORG_HEAVY_SPECIALIST_TOOL_MS", Math.max(Number(agentMs) + 60000, 180000)))
    : Math.max(30000, envNumber("OMEGA_ORG_LIGHT_SPECIALIST_TOOL_MS", Math.max(Number(agentMs) + 30000, 120000)));
}
function specialistTurns(bench) {
  const heavy = isHeavyRuntimeBenchmark(bench);
  if (process.env.OMEGA_ORG_SPECIALIST_TURNS != null && process.env.OMEGA_ORG_SPECIALIST_TURNS !== "") {
    const raw = Math.max(4, envNumber("OMEGA_ORG_SPECIALIST_TURNS", heavy ? 8 : 24));
    if (envFlag(process.env, "OMEGA_ORG_ALLOW_LONG_SPECIALIST", false)) return raw;
    return heavy ? Math.min(raw, Math.max(4, envNumber(["OMEGA_ORG_HEAVY_SPECIALIST_MAX_TURNS", "OMEGA_ORG_SPECIALIST_MAX_TURNS"], 8))) : Math.min(raw, Math.max(4, envNumber(["OMEGA_ORG_LIGHT_SPECIALIST_MAX_TURNS", "OMEGA_ORG_SPECIALIST_MAX_TURNS"], 24)));
  }
  return heavy
    ? Math.max(4, envNumber("OMEGA_ORG_HEAVY_SPECIALIST_TURNS", 8))
    : Math.max(4, Math.min(40, envNumber("OMEGA_ORG_LIGHT_SPECIALIST_TURNS", 24)));
}
const M1_TOOLS = SMOKE ? [] : (() => {
  try {
    return JSON.parse(readFileSync(BRAIN + "/tools.json", "utf8")).map((s) => {
      try {
        const fn = eval("(" + s.code + ")");
        return tool({
          name: s.name,
          description: String(s.description || "").slice(0, 160),
          inputSchema: { [s.param || "query"]: "string" },
          execute: async (input) => {
            try { return { result: await _withTimeout("m1 tool", 15000, () => fn(input)) }; }
            catch (e) { return { error: String(e && e.message || e).slice(0, 120) }; }
          },
        });
      } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
})();
if (!SMOKE) console.log("[omega-org] SHARED brain: merge-on-write ON · " + M1_TOOLS.length + " m1 tools shared to ALL members.");

// ── TOOL-SEARCH ORGAN: do not dump the whole forged/M1 archive into every member prompt.
// The archive can exceed 150 tools; Vertex then pays huge schema/context cost and intermittently rejects requests.
// Keep benchmark-critical tools direct, expose a small relevant top slice, and put the full archive behind
// search_tools/use_tool so agents can discover and invoke capabilities on demand.
let _blockedForgeCodegenOutput, _dedupeTools, _forgeGapQuarantine, _forgeOutputQuarantine, _genomeAllowSet, _genomeDenySet, _hasNativeToolHealth, _isContextUnsuitableTool, _isGenomeExcludedTool, _isHealthQuarantinedTool, _markNativeToolHealth, _retireStaticQuarantinedForgeStore, _toolHealthByName, _toolId, applyGenomeToLiveSelection, loadGenomePopulation, makeToolSearchTools, pruneDroppedTools, recordGenomeVersion, selectRelevantToolPlan, selectRelevantTools, resetGenomeSelectionCaches;

// ── DE-ORPHAN memory.jsonl (379 insights, 0 readers before this). Parse ONCE at init into an array (like M1_TOOLS)
//    — never re-read 379 lines per member. Each line is {benchmark, summary, insight}. A live reader (recallInsights
//    below) filters by the current task's benchmark + keyword and injects the top-k into EVERY member prompt, so the
//    society's accumulated insights finally REACH the members that can act on them. ──
const INSIGHTS = (() => {
  try {
    return readFileSync(BRAIN + "/memory.jsonl", "utf8").split("\n").map((l) => { try { const j = JSON.parse(l); return (j && (j.summary || j.insight)) ? j : null; } catch { return null; } }).filter(Boolean);
  } catch { return []; }
})();
if (!SMOKE) console.log("[omega-org] de-orphaned memory.jsonl: " + INSIGHTS.length + " insights now have a live reader.");
// keyword-overlap recall — TASK-RELEVANT, not generic. An insight qualifies ONLY if it is SAME-BENCHMARK (the strong
// relevance signal) AND shares at least one salient CONTENT word with the brief. The earlier cross-benchmark `s>0`
// floor was a false-positive trap: an ARC grid brief contains "TRAIN" (train pairs), which matched a GAIA insight
// about a "Tri-Rail TRAIN" — injecting 4 off-topic gaia insights into an ARC member with ZERO arc insights to offer.
// Requiring same-benchmark + a real keyword hit means an ARC task with no arc insights gets an EMPTY block (no noise)
// while a GAIA task gets only gaia insights that actually overlap. Ranked by overlap strength.
const _kw = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 4));
function recallInsights(task, brief, k = 4) {
  if (!INSIGHTS.length || !task) return [];
  const want = _kw((brief || "") + " " + (task.id || ""));
  const scored = INSIGHTS.map((it) => {
    if (it.benchmark !== task.benchmark) return { it, s: 0 };   // same-benchmark gate (relevance, not generic fill)
    let overlap = 0;
    const txt = _kw((it.summary || "") + " " + (it.insight || ""));
    for (const w of txt) if (want.has(w)) overlap += 1;
    return { it, s: overlap };                                  // score = real content-word overlap (benchmark already matched)
  }).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, k);
  return scored.map((x) => x.it);
}

// ── BRAIN-MEMORY v2 FLAGS (all DEFAULT-OFF — flags off ⇒ byte-identical live behavior; the running fleet is unchanged).
//   • OMEGA_BRAIN_SQLITE=1   → insight store + recall go through the DURABLE DB-backed ACT-R activation backend
//       (core.SqliteBrainMemoryBackend over node:sqlite at omega-brain/brain.sqlite) instead of the in-memory
//       BrainMemoryBackend + the contamination-prone memory.jsonl side-channel. Real activation = base-level +
//       spreading + relevance + salience, persisted across process restarts. (brain mechanism: ACT-R activation +
//       Complementary Learning Systems durable episodic store + hippocampal sparse index.)
//   • OMEGA_BRAIN_SURPRISE=1 → turn surprise-gated importance ON for the durable backend: a novel/model-violating
//       insight gets higher importance (survives more decay) and a near-duplicate is unsurprising (fades).
//       (brain mechanism: amygdala salience tagging / prediction-error #5/#8.) Only consulted when SQLITE is on.
//   • OMEGA_BRAIN_CONSOLIDATE=1 → at task boundaries, run core.reconcileMemory over the durable population to cluster
//       near-duplicate episodics into ONE semantic summary citing all sources (proposal-only, default DRY-RUN —
//       logs proposals, mutates nothing unless OMEGA_BRAIN_CONSOLIDATE_APPLY=1). (brain mechanism: systems
//       consolidation episodic→semantic / CLS #6 — the growing knowledge graph.)
const BRAIN_SQLITE = process.env.OMEGA_BRAIN_SQLITE === "1";
const BRAIN_SURPRISE = process.env.OMEGA_BRAIN_SURPRISE === "1";
const BRAIN_CONSOLIDATE = process.env.OMEGA_BRAIN_CONSOLIDATE === "1";
const BRAIN_SQLITE_DB = process.env.OMEGA_BRAIN_SQLITE_DB || (BRAIN + "/brain.sqlite");
// Injected semantic embedder seam (coordinated with the parallel embedder agent). If a real embedder is published on
// globalThis.__OMEGA_BRAIN_EMBEDDER (either a fn (text)=>vec|Promise<vec>, or a {embed} object), the durable backend
// uses it for cosine relevance; otherwise FAIL-SOFT to lexical Jaccard (no embedder, no network). Normalized to the
// SqliteBrainEmbed (text)=>vec function shape that core.SqliteBrainMemoryBackend.open({ embed }) expects.
const _injectedEmbedder = (() => {
  try {
    const e = globalThis.__OMEGA_BRAIN_EMBEDDER;
    if (typeof e === "function") return (t) => e(t);
    if (e && typeof e.embed === "function") return (t) => e.embed(t);
  } catch {}
  return undefined;
})();
// ── ASSOCIATIVE MEMORY (deep brain-memory wiring): a Hebbian-LINKED GRAPH with spreading-activation recall, replacing
//    the flat keyword match above. Seeded from the persisted insights at startup so the society's memory is a
//    TRAVERSABLE graph (co-occurring tags wire association edges), not a flat list it keyword-matches. OFFLINE —
//    lexicalSimilarityPort default, NO embedder/API. store()/retrieve() bodies are synchronous (async is only the
//    interface), so the seed is effectively synchronous. FAIL-SAFE: null on any error → recall falls back to keyword.
//    DEFAULT (flags off): the original in-memory backend below — UNCHANGED. SQLITE on: the durable DB backend.
const brainMemory = await (async () => {
  if (BRAIN_SQLITE) {
    // DURABLE path: open the DB-backed ACT-R activation store. Seed-ONCE-if-empty (brain.sqlite persists across
    // restarts; re-seeding every process start of every team would duplicate the corpus unboundedly). FAIL-SAFE:
    // null on any error → recall falls back to keyword (the same contract as the in-memory path).
    try {
      if (SMOKE || !core.SqliteBrainMemoryBackend) return null;
      const b = await core.SqliteBrainMemoryBackend.open(BRAIN_SQLITE_DB, {
        ...(BRAIN_SURPRISE ? { surpriseImportance: true } : {}),
        ...(_injectedEmbedder ? { embed: _injectedEmbedder } : {})
      });
      const seeded = (await b.stats()).count;
      if (seeded === 0) {
        for (const it of INSIGHTS) {
          try {
            const content = String((it.summary || "") + " " + (it.insight || "")).slice(0, 500);
            if (!content.trim()) continue;
            await b.store({ content, tags: [String(it.benchmark || "?"), ...[..._kw(content)].slice(0, 8)], metadata: { benchmark: it.benchmark } });
          } catch {}
        }
      }
      return b;
    } catch { return null; }
  }
  // DEFAULT in-memory path — UNCHANGED from before the v2 wiring (flags off ⇒ byte-identical).
  try {
    if (SMOKE || !core.BrainMemoryBackend) return null;
    const b = new core.BrainMemoryBackend();
    for (const it of INSIGHTS) {
      try {
        const content = String((it.summary || "") + " " + (it.insight || "")).slice(0, 500);
        if (!content.trim()) continue;
        b.store({ content, tags: [String(it.benchmark || "?"), ...[..._kw(content)].slice(0, 8)], metadata: { benchmark: it.benchmark } });
      } catch {}
    }
    return b;
  } catch { return null; }
})();
// OFF-path (BRAIN_SQLITE false) renders the ORIGINAL string BYTE-IDENTICAL; only the SQLITE-on branch differs.
if (!SMOKE) console.log("[omega-org] brain-memory: " + (brainMemory ? (BRAIN_SQLITE ? ("DURABLE sqlite-brain activation store @ " + BRAIN_SQLITE_DB + (BRAIN_SURPRISE ? " (surprise-gated salience ON)" : "") + (_injectedEmbedder ? " (semantic embedder injected)" : " (lexical relevance)") + " seeded from " + INSIGHTS.length + " insights (spreading-activation recall ON)") : ("associative graph seeded from " + INSIGHTS.length + " insights (spreading-activation recall ON)")) : "unavailable — keyword recall fallback") + ".");

function runtimeRecallForTask(task, member) {
  if (!task) return null;
  return createRuntimeRecallBridge({
    brainMemory,
    fallbackRecall: (query, k) => recallInsights(task, query, k),
    task,
    benchmark: task.benchmark,
    member,
    ledgerFile: BRAIN + "/context-events.jsonl",
    maxChars: Math.max(120, Math.min(2000, Number(process.env.OMEGA_ORG_CONTEXT_RECALL_MAX_CHARS || 700))),
    enabled: process.env.OMEGA_ORG_CONTEXT_RUNTIME_RECALL !== "0",
  });
}

// ── GENERATIVE EMERGENCE: the society has FIXED roles (lead/analyst/engineer/…) PLUS the ability to CREATE a
//    SPECIALIZED member on demand when a task needs a capability the roster lacks. Specialists PERSIST (compound,
//    shared, merge-on-write) so a specialist spawned once is reused forever. (This is `forge`, but for MEMBERS.) ──
const SPECIALISTS_FILE = BRAIN + "/specialists.json";
const loadSpecialists = () => { try { return JSON.parse(readFileSync(SPECIALISTS_FILE, "utf8")); } catch { return []; } };
const GENOME = BRAIN + "/genome.json";
const CONSCIOUSNESS_FILE = BRAIN + "/consciousness.json";
const LINEAGE_DAG_FILE = BRAIN + "/lineage-dag" + TEAM_SFX + ".json";   // tamper-evident DAG summary (omega-org-lineage/v0), per team
const LINEAGE_LEDGER_FILE = BRAIN + "/lineage-ledger" + TEAM_SFX + ".json"; // the grounded lineageLedger's OWN hash-chain schema (organ #6 persistence) — PER-TEAM
const ORG_LEDGER = process.env.OMEGA_ORG_LEDGER || resolve(RUN_OUTPUT_ROOT, "omega-org.ledger.jsonl");
const ORG_AUDIT_LEDGER = process.env.OMEGA_ORG_AUDIT_LEDGER || resolve(RUN_OUTPUT_ROOT, "omega-org.audit.jsonl");
const ORG_MESH_FILE = process.env.OMEGA_ORG_MESH_FILE || resolve(RUN_OUTPUT_ROOT, "omega-org.mesh.json");
const POST_ORACLE_REPAIR_FILE = process.env.OMEGA_POST_ORACLE_REPAIR_FILE || resolve(BRAIN, "post-oracle-repair-contracts.jsonl");
const TASK_FRESHNESS_STATE_FILE = resolve(BRAIN, "task-freshness-state.json");
// A9 PER-GENOME FITNESS ATTRIBUTION (wired): credit each EXECUTED grade to THIS genome (the agent-branch the fleet
// launched, OMEGA_MATRIX_AGENT_ID) into a shared, lock-free, append-only ledger the matrix aggregates to promote-on-
// proof (restage). In a single global society, a process can contain many lineage slots; credit is then mapped from
// producer/member + worked-assignee evidence to the member's lineage, instead of collapsing every outcome onto one
// process-global OMEGA_MATRIX_AGENT_ID. No-op when there is neither a lineage roster nor a matrix agent id.
const MATRIX_AGENT_ID = process.env.OMEGA_MATRIX_AGENT_ID || "";
const MATRIX_LINEAGE_ROSTER = parseLineageRosterJson(process.env.OMEGA_MATRIX_LINEAGE_ROSTER_JSON || "[]");
const FITNESS_LEDGER = process.env.OMEGA_ORG_FITNESS_LEDGER || resolve(BRAIN, "fitness-attribution.jsonl");
const recordFitness = (task, ok, by) => {
  try {
    const memberOrder = [
      ...DEFAULT_SOCIETY_MEMBER_ORDER,
      ...[...WORKED_ASSIGNEES],
    ];
    const rows = attributionRowsForOutcome({
      task,
      ok: !!ok,
      by,
      ts: new Date().toISOString(),
      workedAssignees: [...WORKED_ASSIGNEES],
      matrixAgentId: MATRIX_AGENT_ID,
      lineageRoster: MATRIX_LINEAGE_ROSTER,
      memberOrder,
    });
    if (!rows.length) return;                              // not a population genome or no trustworthy member evidence
    for (const row of rows) appendFileSync(FITNESS_LEDGER, JSON.stringify(row) + "\n");
  } catch {}
};
const appendOrgAudit = (row) => { try { appendFileSync(ORG_AUDIT_LEDGER, JSON.stringify(row) + "\n"); } catch {} };
const persistOrgMeshSnapshot = createOrgMeshPersistence({
  meshFile: ORG_MESH_FILE,
  teamId: TEAM_ID,
  env: process.env,
  stamp: stampOmegaSchemaVersion,
});
function appendToolForgeWitness(input = {}) {
  try {
    for (const row of buildToolForgeRuntimeWitnessRows({
      team: TEAM_ID,
      ...input,
    })) appendOrgAudit(row);
  } catch {}
}
function parseJsonArrayEnv(name) {
  try {
    const value = JSON.parse(process.env[name] || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}
function emitLineageMemoryActivation() {
  const enabled = process.env.OMEGA_LINEAGE_MEMORY_ENABLED === "1" || process.env.OMEGA_RSI_LINEAGE_MEMORY === "1";
  const agentId = process.env.OMEGA_LINEAGE_MEMORY_AGENT_ID || MATRIX_AGENT_ID;
  if (!enabled || !agentId) return null;
  try {
    const ancestry = parseJsonArrayEnv("OMEGA_LINEAGE_MEMORY_ANCESTRY_JSON");
    const baseDir = process.env.OMEGA_LINEAGE_MEMORY_BASE_DIR || "";
    const expectedDir = process.env.OMEGA_LINEAGE_MEMORY_DIR || (baseDir ? lineageMemoryDir(baseDir, agentId) : "");
    const readChain = lineageReadChain(agentId, ancestry);
    const routeKey = routeMemoryKey(agentId, "task:" + (process.env.OMEGA_ORG_SELECTED_BENCHMARKS || process.env.OMEGA_ORG_BENCHMARK || "all"));
    const expectedResolved = expectedDir ? resolve(expectedDir) : "";
    const brainResolved = resolve(BRAIN);
    const brainDirMatches = !!expectedResolved && brainResolved === expectedResolved;
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "lineage-memory",
      protocol: "omega-lineage-memory/v0",
      team: TEAM_ID,
      agentId,
      enabled: true,
      namespaceMode: brainDirMatches ? "per-lineage-dir" : "route-key-only",
      brainDir: BRAIN,
      expectedDir,
      brainDirMatches,
      readChain,
      inheritanceBase: inheritanceBase(agentId, ancestry),
      routeKey,
      sharedRouteKey: routeMemoryKey(agentId, "global:insight", { perLineage: false }),
    });
    return { agentId, routeKey, brainDirMatches };
  } catch {
    return null;
  }
}
emitLineageMemoryActivation();
function emitVerifierFabricTraveler(task, result = {}, opts = {}) {
  if (process.env.OMEGA_ORG_VERIFIER_FABRIC === "0") return null;
  if (!task) return null;
  try {
    const candidateCount = Math.max(0, Number(opts.candidateCount) || 0);
    const acceptedCount = Math.max(0, Number(opts.acceptedCount) || 0);
    const oracleCalled = opts.oracleCalled !== false;
    const oracle = result && result.skipped ? "skip" : (result && result.ok ? "pass" : "fail");
    const stations = [
      { id: "candidate-artifact", required: true, passed: candidateCount > 0, detail: "candidates=" + candidateCount },
      { id: "acceptance-gate", required: true, passed: acceptedCount > 0, detail: "accepted=" + acceptedCount },
      { id: "execution-oracle", required: true, passed: oracleCalled && !(result && result.skipped), detail: oracleCalled ? "oracle-called" : "oracle-not-called" },
      { id: "oracle-verdict", required: true, passed: !!(result && result.ok), detail: oracle },
    ];
    const traveler = travelerComplete(stations);
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "verifier-fabric",
      protocol: VERIFIER_FABRIC_PROTOCOL,
      benchmark: task.benchmark,
      task: task.id,
      team: TEAM_ID,
      source: opts.source || "oracle",
      travelerOk: !!traveler.ok,
      oracle,
      stationCount: stations.length,
      passedStations: traveler.passed || [],
      skippedStations: traveler.skipped || [],
      failedStations: traveler.failed || [],
      stations: stations.map((s) => ({ id: s.id, required: s.required !== false, passed: s.passed === true, detail: s.detail })),
      reason: String(result && result.reason || "").slice(0, 240),
    });
    return traveler;
  } catch {
    return null;
  }
}
try {
  appendOrgAudit({
    ts: new Date().toISOString(),
    kind: "runtime-paths",
    team: process.env.TEAM_ID || "0",
    ...runtimePathResolutionSummary({
      env: process.env,
      liveRepo: LIVE_REPO,
      coreRoot: CORE_ROOT,
      resolvedCoreDist: CORE,
    }),
    sourceRoot: SOURCE_ROOT,
    runOutputRoot: RUN_OUTPUT_ROOT,
    // C3b 2a follow-up: were the intrinsic prototypes frozen before the editable modules were evaluated?
    intrinsicsFrozen: RUNNER_INTRINSICS.hardened === true,
  });
} catch {}
const isBenchmarkLedgerRow = (row) => !!(row && row.benchmark && row.task && Object.prototype.hasOwnProperty.call(row, "solved") && row.oracle);
// Stamp the runner's source commit + matrix id on every benchmark row so honest
// fitness is ATTRIBUTABLE per runner (the enabler for champion-vs-candidate: which
// runner solved which fresh task). Env is set per lane by the fleet.
const RUNNER_SOURCE_COMMIT = process.env.OMEGA_MATRIX_SOURCE_COMMIT || null;
const RUNNER_MATRIX_ID = process.env.OMEGA_MATRIX_ID || null;
const appendBenchmarkLedger = (row) => {
  try {
    if (isBenchmarkLedgerRow(row)) {
      if (row.sourceCommit == null && RUNNER_SOURCE_COMMIT) row.sourceCommit = RUNNER_SOURCE_COMMIT;
      if (row.matrixId == null && RUNNER_MATRIX_ID) row.matrixId = RUNNER_MATRIX_ID;
      // HONEST pass@k accounting: the container/patch oracles report "graded X/Y candidate(s)" where X is the
      // WINNING attempt index (the loop returns on the first pass). Stamp that as gradedAttempt so the honest
      // scoreboard's attemptsToSolve can gate pass@1 correctly — a win on attempt 3 is pass@3, not pass@1. Without
      // this the scoreboard defaulted every container-graded solve to "1 attempt" and silently counted pass@k
      // wins as pass@1 (the tb2 inflation). Parsed from the row's own reason so it also cleans historical rows.
      if (row.gradedAttempt == null && typeof row.reason === "string") {
        const m = row.reason.match(/graded\s+(\d+)\s*\/\s*(\d+)\s+candidate/i);
        if (m) row.gradedAttempt = Math.max(1, Number(m[1]) || 1);
      }
      appendFileSync(ORG_LEDGER, JSON.stringify(row) + "\n");
      return true;
    }
    appendOrgAudit({ ts: new Date().toISOString(), kind: "ledger-diverted", row });
    return false;
  } catch { return false; }
};
const FLEET_PIDS = resolve(CTX, "omega-fleet.pids.json");
const FLEET_RUN_START = resolve(CTX, "omega-fleet.run-start.json");
function emitOrganActivationProofAudit(task, reason = "") {
  if (CANDIDATE) return null; // gate-side: reads the operator source-lineage and promotion-decision ledgers
  if (!envFlag(process.env, "OMEGA_ORG_ACTIVATION_PROOF_AUDIT", true)) return null;
  try {
    const limit = Math.max(1000, Math.floor(Number(process.env.OMEGA_ACTIVATION_PROOF_JSONL_LIMIT || 25000)));
	    const proof = proveOrganActivations({
	      auditRows: loadJSONL(ORG_AUDIT_LEDGER, limit),
	      ledgerRows: loadJSONL(ORG_LEDGER, limit),
	      contextRows: loadJSONL(BRAIN + "/context-events.jsonl", limit),
	      mutationRows: loadJSONL(BRAIN + "/society-mutation-queue.jsonl", limit),
	      mutationActuationRows: loadJSONL(BRAIN + "/society-mutation-actuations.jsonl", limit),
	      sourceEditPatternRows: loadJSONL(BRAIN + "/source-edit-patterns.jsonl", limit),
	      sourceLineageRows: [
	        ...loadJSONL(SOURCE_LINEAGE_LEDGER, limit),
	        ...loadJSONL(resolve(CTX, "rsi-git/ledgers/source-lineage.jsonl"), limit),
	      ],
	      promotionDecisionRows: loadJSONL(resolve(CTX, "rsi-git/ledgers/promotion-decisions.jsonl"), limit),
	      matrixState: loadJSON(BRAIN + "/matrix-state.json", null),
	      meshDoc: loadJSON(ORG_MESH_FILE, null),
	      forgedTools: loadJSON(BRAIN + "/forged-org-tools.json", []),
	      specialists: loadSpecialists(),
	    });
    const summary = summarizeOrganActivationProof({ catalog: societyOrganCatalog(), proof });
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "organ-activation-proof",
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: process.env.TEAM_ID || "0",
      reason: String(reason || "").slice(0, 180),
      ...summary,
    });
    console.log("[omega-org] ORGAN-ACTIVATION-PROOF active=" + summary.activeCount + " inactive=" + summary.inactiveCount + " core=" + summary.coreActive + "/" + summary.coreTotal + ".");
    return summary;
  } catch (e) {
    appendOrgAudit({ ts: new Date().toISOString(), kind: "organ-activation-proof-error", benchmark: task && task.benchmark, task: task && task.id, team: process.env.TEAM_ID || "0", reason: String(e && e.message ? e.message : e).slice(0, 220) });
    return null;
  }
}
function latestBenchmarkTaskKeyFromLedger() {
  try {
    const rows = loadJSONL(ORG_LEDGER, 200).filter((row) => row && row.benchmark && row.task && row.oracle);
    const row = rows.at(-1);
    return row ? String(row.benchmark) + ":" + String(row.task) : "";
  } catch {
    return "";
  }
}
function emitTaskFreshnessAudit(task, source = "task-start") {
  try {
    const state = loadJSON(TASK_FRESHNESS_STATE_FILE, {});
    const previousTaskKey = String(state.currentTaskKey || state.taskKey || latestBenchmarkTaskKeyFromLedger() || "");
    const summary = taskFreshnessRuntimeSummary({
      expectedTask: task,
      currentTask: CURRENT_TASK,
      previousTaskKey,
      source,
    });
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "task-freshness",
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: process.env.TEAM_ID || "0",
      ...summary,
    });
    writeJSONAtomic(TASK_FRESHNESS_STATE_FILE, {
      protocol: summary.protocol,
      updatedAt: new Date().toISOString(),
      currentTaskKey: summary.currentTaskKey,
      previousTaskKey: summary.previousTaskKey,
      source: summary.source,
    });
    return summary;
  } catch (e) {
    appendOrgAudit({ ts: new Date().toISOString(), kind: "task-freshness-error", benchmark: task && task.benchmark, task: task && task.id, team: process.env.TEAM_ID || "0", reason: String(e && e.message ? e.message : e).slice(0, 220) });
    return null;
  }
}
function currentFleetRunStartedAtIso() {
  if (CANDIDATE) return process.env.OMEGA_FLEET_RUN_STARTED_AT || null; // gate-side: no fleet pid or run-start file
  try {
    if (process.env.OMEGA_FLEET_RUN_STARTED_AT && !Number.isNaN(Date.parse(process.env.OMEGA_FLEET_RUN_STARTED_AT))) return process.env.OMEGA_FLEET_RUN_STARTED_AT;
  } catch {}
  try {
    const marker = loadJSON(FLEET_RUN_START, {});
    if (marker && marker.startedAt && !Number.isNaN(Date.parse(marker.startedAt))) return marker.startedAt;
  } catch {}
  try { return new Date(statSync(FLEET_PIDS).mtimeMs).toISOString(); } catch { return null; }
}
const memoryApi = await import(BRAIN + "/memory.mjs").catch(() => ({}));
const memoryRemember = typeof memoryApi.remember === "function" ? memoryApi.remember : (e) => appendFileSync(BRAIN + "/memory.jsonl", JSON.stringify(e) + "\n");
const memoryRender = typeof memoryApi.renderMemory === "function" ? memoryApi.renderMemory : () => "";
const memoryStats = typeof memoryApi.stats === "function" ? memoryApi.stats : () => ({ entries: INSIGHTS.length, byBenchmark: {}, tools: M1_TOOLS.length });
const consciousnessSchema = core.createConsciousnessSchema ? core.createConsciousnessSchema({ currentVersion: 0 }) : null;
const { appendTeamRoomNote, ledgerOracleForProgress, readTeamRoomBlock, roomPathForBenchmark, sharedConsciousnessBlock, updateSharedConsciousness } = createConsciousnessRuntime({
  ARC_DIR,
  BRAIN,
  CONSCIOUSNESS_FILE,
  INSIGHTS,
  M1_TOOLS,
  ORG_LEDGER,
  TASK_OVERRIDE,
  TEAM_ID,
  TEAM_ROOMS_ENABLED,
  TEAM_ROOM_DIR,
  appendFileSync,
  consciousnessSchema,
  currentFleetRunStartedAtIso,
  failedMemory,
  forgeStore,
  isMatrixMissionBenchmark,
  loadJSON,
  loadSpecialists,
  matrixMissionGoalActuationPolicy,
  matrixMissionGoalReservedForMatrixLane,
  memoryStats,
  mkdirSync,
  readFileSync,
  readdirSync,
  stampOmegaSchemaVersion,
  verifiedMemory,
  withBrainFileLock,
  writeJSONAtomic,
}, {
  get CURRENT_BRANCH_REF() { return CURRENT_BRANCH_REF; },
  set CURRENT_BRANCH_REF(value) { CURRENT_BRANCH_REF = value; },
  get CURRENT_GENERATION() { return CURRENT_GENERATION; },
  set CURRENT_GENERATION(value) { CURRENT_GENERATION = value; },
  get MATRIX_V2() { return MATRIX_V2; },
  get MISSION() { return MISSION; },
  get activeGoal() { return activeGoal; },
});

// ── REAL FORGE (replaces the THEATER forge_tool) ──────────────────────────────
// RuntimeToolForge: the model WRITES a tool + self-tests, the engine EXECUTES the tests
// out-of-band (DGM reward-hack guard), and adopts it ONLY on green. forge.registeredTools()
// are then live, callable ToolDefinitions — threaded into the NEXT member's tools array so a
// tool the engineer forges is callable by the reviewer SAME run. store=forgeStore → on the
// NEXT run it recompiles every persisted record (the compounding ratchet).
// NOTE: SMOKE's stub provider does not emit a valid {code,tests} forge response, so the forge
// simply never adopts under smoke — the WIRING (forge present, registeredTools threaded) is
// still exercised end-to-end without spend.
// ── TIER-3 FORGE SANDBOX (default-OFF; unsafe local mode requires double opt-in) ────────────────────
// When ON, a forged tool MAY declare runtime:"sandbox" + language:"python"|"node" + deps:[...] and its
// body runs as a REAL subprocess (deps/network/non-JS) — the "build anything" enabler. SECURITY MODEL:
//   • ENV-SCRUBBED (inheritEnv:false → child process.env has NO secrets, PATH/HOME only). This is the
//     LOAD-BEARING defense: model-written, network-capable code finds no API key to exfiltrate.
//   • ISOLATED ROOT — a per-process mkdtemp dir, NEVER the task workspace / CTX (which holds ARC/GAIA
//     gold data + task material). The forged script (__omega_forge_tool-<hash>.*) is written there, so a
//     sandbox tool cannot pollute task files or expose itself to graders via the workspace.
//   • commandDenylist — defense-in-depth ONLY (it gates the COMMAND LINE, e.g. blocks `rm -rf`, not what
//     the interpreter body does once running). NOT real containment; the env-scrub is.
//   • NETWORK is allowed (the whole point). NOTE: LocalSandbox is NOT OS-level network/process isolation —
//     a forged body has full network + can read host paths the OS user can read. REAL containment for
//     network-on is DockerSandbox (createSandbox({mode:"docker",network,...})); LocalSandbox+network here
//     is an explicit opt-in-accept-risk. Both flags are required so a stale
//     OMEGA_FORGE_SANDBOX=1 cannot silently re-enable host execution.
const FORGE_SANDBOX_ON = RUNTIME_SECURITY_POLICY.forgeSandboxEnabled;
// Pure forged JavaScript is also executable code: core materializes it with
// `new Function`, which is not a security boundary and can reach host globals.
// Keep live compilation disabled until forge execution moves to OS isolation.
const FORGE_CODE_EXECUTION_ON = RUNTIME_SECURITY_POLICY.forgeCodeExecutionEnabled;
({ _blockedForgeCodegenOutput, _dedupeTools, _forgeGapQuarantine, _forgeOutputQuarantine, _genomeAllowSet, _genomeDenySet, _hasNativeToolHealth, _isContextUnsuitableTool, _isGenomeExcludedTool, _isHealthQuarantinedTool, _markNativeToolHealth, _retireStaticQuarantinedForgeStore, _toolHealthByName, _toolId, applyGenomeToLiveSelection, loadGenomePopulation, makeToolSearchTools, pruneDroppedTools, recordGenomeVersion, selectRelevantToolPlan, selectRelevantTools, resetGenomeSelectionCaches } = createToolLibraryRuntime({
  BRAIN,
  CTX,
  FORGE_SANDBOX_ON,
  SMOKE,
  TOOL_CONTEXT_SUITABILITY_PROTOCOL,
  _withTimeout,
  appendToolForgeWitness,
  forgeStore,
  isEmptyResult,
  isQuarantinedToolHealthRecord,
  loadJSON,
  pruneRecords,
  readFileSync,
  resolve,
  selectToolsForContext,
  statSync,
  tool,
  toolContextSuitability,
  toolHealth,
  upsertVersion,
  writeFileSync,
}, {
  get CURRENT_GENERATION() { return CURRENT_GENERATION; },
  set CURRENT_GENERATION(value) { CURRENT_GENERATION = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
}));
let _forgeSandbox = null;       // ONE per process (reused across tasks); lazily built; temp dir cleaned on exit
let _forgeSandboxRoot = null;
function _buildForgeSandbox() {
  if (!FORGE_SANDBOX_ON) return undefined;
  if (_forgeSandbox) return _forgeSandbox;
  try {
    _forgeSandboxRoot = mkdtempSync(resolve(tmpdir(), "omega-forge-sbx-"));
    _forgeSandbox = new LocalSandbox({
      mode: "local",
      root: _forgeSandboxRoot,
      inheritEnv: false,                 // ENV-SCRUB — the load-bearing secret defense
      // Destructive-command guard (defense-in-depth on the command line; the env-scrub is the real defense).
      commandApproval: {
        deny: ["rm -rf", "mkfs", "dd if=", ":(){", "shutdown", "reboot", "> /dev/", "chmod -R 777 /", "sudo "],
        defaultDecision: "allowed",
      },
    });
    try {
      process.once("exit", () => { try { if (_forgeSandboxRoot) rmSync(_forgeSandboxRoot, { recursive: true, force: true }); } catch {} });
    } catch {}
    if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] UNSAFE LOCAL FORGE SANDBOX ON — explicit double opt-in; rooted at " + _forgeSandboxRoot + " (network allowed; not OS-isolated)");
    return _forgeSandbox;
  } catch (e) {
    console.log("[omega-org] FORGE SANDBOX build FAILED (staying pure-only): " + (e && e.message || e));
    return undefined;
  }
}

let forge = null;
function buildForge() {
  if (!FORGE_CODE_EXECUTION_ON) return null;
  _retireStaticQuarantinedForgeStore();
  const bench = CURRENT_TASK && CURRENT_TASK.benchmark ? String(CURRENT_TASK.benchmark) : "unknown";
  const brief = (() => {
    try {
      if (CURRENT_TASK && ADAPTERS[bench] && typeof ADAPTERS[bench].brief === "function") {
        return String(ADAPTERS[bench].brief(CURRENT_TASK) || "").replace(/\s+/g, " ").slice(0, 900);
      }
      if (CURRENT_TASK && bench === "arc") {
        return arcVisibleTaskPrompt(CURRENT_TASK).slice(0, 900);
      }
    } catch {}
    return "";
  })();
  const domainHint = bench === "arc"
    ? "ARC grid tasks: favor reusable grid/object/symmetry/recoloring/tiling helpers."
    : bench === "gaia"
      ? "GAIA tasks: favor reusable retrieval, parsing, media/file, date, unit, table, and evidence-normalization helpers."
      : bench === "finance"
        ? "Finance tasks: favor reusable filing/table extraction, numeric normalization, period matching, and tolerance-safe calculation helpers."
        : "General benchmark tasks: favor reusable parsing, transformation, verification, and normalization helpers.";
  const sandbox = _buildForgeSandbox();
  // TIER-3: when a sandbox is wired, the model MAY choose a sandboxed runtime for capabilities the pure JS
  // path cannot reach (a dependency, the network, or a non-JS language). Default stays the pure in-process
  // path. When no sandbox is wired, this clause is absent and the strict pure-only contract is unchanged.
  const sandboxClause = sandbox
    ? " IF AND ONLY IF a capability genuinely needs a third-party dependency, the network, or a non-JavaScript language, you MAY instead emit a SANDBOXED tool: set runtime:\"sandbox\", language:\"python\" or \"node\", and deps:[\"pkg\", ...] for any packages to install. A python body must define `def tool(input):` (a single dict arg) and return a JSON-serializable value; a node body must define `function tool(input){...}`. It runs in an isolated, env-scrubbed subprocess (no host secrets). PREFER the pure in-process JavaScript path for anything that does not actually need deps/network/non-JS — only reach for the sandbox when the pure path truly cannot do it."
    : "";
  const rawCodegen = createIterativeCodegenFromProvider(provider, {
    name: "forge-codegen",
    instructions: "You forge small, reusable, parameterized tools that help the whole Omega society on future benchmark tasks, not one-off answers. Current benchmark: " + bench + ". " + domainHint + (brief ? " Current task context, for capability grounding only: " + brief : "") + " By DEFAULT write a pure deterministic JavaScript function, a JSON-schema properties object inputSchema, and self-tests. The default function must be a pure input-to-output helper: no require/import, fs/path/process, child_process, network, filesystem reads/writes, workspace inspection, hard-coded task answers, gold labels, paths, secrets, or the current instance; the tool must generalize." + sandboxClause,
    model: MODEL,
  });
  const codegen = {
    generate: async (gap, retrievedSkills, priorFailures) => {
      const blockedGap = _forgeGapQuarantine(gap);
      if (blockedGap) {
        try { console.log("[FORGE_CODEGEN_QUARANTINE] gap=" + JSON.stringify(String(gap && gap.capability || "").slice(0, 160)) + " reason=" + JSON.stringify(blockedGap)); } catch {}
        return _blockedForgeCodegenOutput(blockedGap);
      }
      const out = await rawCodegen.generate(gap, retrievedSkills, priorFailures);
      const blockedOut = _forgeOutputQuarantine(out);
      if (blockedOut) {
        try { console.log("[FORGE_CODEGEN_QUARANTINE] gap=" + JSON.stringify(String(gap && gap.capability || "").slice(0, 160)) + " reason=" + JSON.stringify(blockedOut)); } catch {}
        return _blockedForgeCodegenOutput(blockedOut);
      }
      return out;
    }
  };
  // G1 — DIAGNOSE PORT (was DEAD): without this the RuntimeToolForge fell back to NOOP_DIAGNOSE, which
  // re-emits identical code every round, so the multi-round diagnose→revise→retest loop never actually
  // ran (a single-shot forge). Wire a real provider-backed explain-then-patch port (mirrors the codegen
  // agent — model is the load-bearing field) so a forge that fails its self-tests is genuinely revised
  // across rounds. The diagnose port is NOT routed through _forgeOutputQuarantine, but its patchedCode
  // still passes the same makeTestExecutingValidator gate (eval-shim + non-empty probe) at adoption, so a
  // bad patch cannot be adopted — a conscious, gated asymmetry, not an oversight.
  const diagnose = createDiagnoseFromProvider(provider, {
    name: "forge-diagnose",
    instructions: "You debug forged tools whose self-tests failed: explain the most likely cause, then return corrected JavaScript (patchedCode) or corrected tests (patchedTests). Keep the tool pure and deterministic — no require/import, fs/path/process, child_process, network, hard-coded answers, gold labels, paths, or secrets; it must generalize.",
    model: MODEL,
  });
  if (process.env.OMEGA_ORG_DEBUG) console.log("[omega-org] FORGE diagnose port WIRED (multi-round revise enabled; bench=" + bench + " maxIterations=" + Math.max(8, Number(process.env.OMEGA_ORG_FORGE_ITERS || 0)) + ")");
  // health: the shared runtime health ledger (Part 2) — every adopted/persisted tool's execute path reports
  // ok/empty/error so bad tools are visible. selfHeal: the auto repair-or-retire pass, DEFAULT-OFF behind
  // OMEGA_FORGE_SELFHEAL=1 (admission + tracking work without it; only the auto-modify is gated).
  // sandbox: TIER-3 — when wired (OMEGA_FORGE_SANDBOX=1), makeSandboxAwareValidator + sandbox-execute fire for
  // runtime:"sandbox" tools; absent ⇒ fail-closed (sandbox forges rejected, pure path byte-identical).
  return new RuntimeToolForge({ codegen, diagnose, store: forgeStore, health: toolHealth, selfHeal: process.env.OMEGA_FORGE_SELFHEAL !== "0", maxForgesPerRun: Math.max(20, Number(process.env.OMEGA_ORG_MAX_FORGES || 0)), maxIterations: Math.max(8, Number(process.env.OMEGA_ORG_FORGE_ITERS || 0)), ...(sandbox ? { sandbox } : {}) });
}

// ── TRACING (additive) — real per-agent TraceEvents threaded into every runAgent via `trace:`.
// SMOKE uses an in-memory sink only. The exporter (FutureAgiTraceExporter) is NOT a sink — it is
// called separately at pass boundaries with traceFile.list(); see exportTraces() in main().
// FileTraceSink REMOVED: 13 processes atomic-writing one org-traces.json raced on rename → 807 ENOENT crashes that
// killed members. FI_OTEL_ENDPOINT is unset so traceFile.list() was never read (pure waste + memory). The
// ConsoleTraceSink (→ team log) already captures every event. If FI export is ever wanted, attach a per-process
// InMemoryTraceSink — never a shared file sink across the fleet.
const traceFile = null;
const traceSink = SMOKE ? new InMemoryTraceSink() : new ConsoleTraceSink();

// ── MISSION CHARTER (the rootCharter goal — the STANDING mission, not one benchmark) ──
const MISSION = "Continuously improve Omega's ability to solve the 5 benchmarks (GAIA, ARC-AGI-2, Finance-Agent-v2, SWE-bench Verified, Terminal-Bench 2). Solve their tasks AND forge reusable tools + capabilities that make the whole society better over time. When you discover a better method, keep it in shared memory so every team and every future task benefits.";
// ── HUMAN GOVERNANCE (the chat entry writes here; the society READS it live every round) ──
const GOV = process.env.OMEGA_GOVERNANCE_FILE || resolve(CANONICAL_RUNS, "governance-feedback.md");
const MATRIX_V2 = process.env.OMEGA_MATRIX_V2 === "1";
const MATRIX_ESCALATIONS = process.env.OMEGA_MATRIX_ESCALATIONS || (BRAIN + "/matrix-escalations.jsonl");
const MATRIX_EVENTS_FILE = process.env.OMEGA_MATRIX_EVENTS || (BRAIN + "/matrix-events.jsonl");
const MATRIX_FEEDBACK_FILE = process.env.OMEGA_MATRIX_FEEDBACK || (BRAIN + "/matrix-feedback.jsonl");
const GOALS_FILE = BRAIN + "/goals.json";
const { SOURCE_PROMOTION_LEDGER, activeGoal, activeGoals, goalStamp, governance, knowledge, matrixIdleSourceActuationKey, matrixPreferredGoalIds, matrixSourceActuationCloseBlock, matrixSourceActuationReadyForGoalIds, mutateGoalsState, persistMatrixIdleSourceActuationFindings, persistSocietyImprovementOrganFindings } = createMatrixGovernanceRuntime({
  BRAIN,
  CTX,
  GOALS_FILE,
  GOV,
  MATRIX_EVENTS_FILE,
  MATRIX_FEEDBACK_FILE,
  MATRIX_V2,
  ORG_AUDIT_LEDGER,
  ORG_LEDGER,
  SOURCE_LINEAGE_LEDGER,
  appendFileSync,
  appendOrgAudit,
  appendToolForgeWitness,
  compactMatrixGoals,
  isMatrixGoalTerminalStatus,
  loadJSON,
  loadJSONL,
  matrixMissionGoalActuationPolicy,
  planSocietyImprovementWork,
  readFileSync,
  resolve,
  sourceLiveCommitForActuation,
  statSync,
  withBrainFileLock,
  writeJSONAtomic,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
});

function arcVisibleTaskPrompt(task) {
  const train = task && Array.isArray(task.train) ? task.train : [];
  const tests = (task && Array.isArray(task.test) ? task.test : []).map((p, i) => ({ index: i, input: p.input }));
  return "ARC task: write `def solve(grid)` that maps each TRAIN input to its exact output and generalises to the TEST inputs.\n" +
    "TRAIN PAIRS:\n" + JSON.stringify(train) + "\n" +
    "TEST INPUTS (outputs withheld by the oracle):\n" + JSON.stringify(tests);
}

// ============================================================================
// THE CANDIDATE → ORACLE CHANNEL  (the core design decision — wired explicitly)
//
// Members call the `propose_solution` tool, which appends the candidate (code/answer/patch)
// to a module-level store keyed by the current task. For TB2, members also mutate a live
// task container; pushCandidate captures the current work-container ref so the oracle can
// grade the same filesystem state instead of a later/clobbered container.
// ============================================================================
let CURRENT_TASK = null;            // {benchmark, id, train:[{input,output}], test:[{input}], referenceHandle} (no reference fields: every setter strips them)
let CURRENT_TASK_BATCH_PROMPT = "";  // rendered same-society n-task workboard/tree for the active task cell
let CURRENT_TASK_BATCH_STATS = null; // active task-batch stats; maxPerTaskCells drives same-task member waves
let CURRENT_CELL_COMMITTEE = null;   // dynamic per-task-cell team plan (roles, pipeline, versioning policy)
let CURRENT_CELL_COMMITTEE_PROMPT = "";
let CURRENT_CELL_COMMITTEE_RUNTIME = null; // active committee execution phase for candidate postprocess scheduling
let CURRENT_CELL_SCHEDULE = null;    // bounded role-wave execution schedule for the current task cell
let CURRENT_CELL_SCHEDULE_PROMPT = "";
let CURRENT_ACTIVE_ROLE_SPEC = null; // role-emergence output for the current task cell, shared by tree/delegation/mesh
let CURRENT_TASK_LIFECYCLE_ORGANS = null; // read-only lifecycle adapters consume facts from inline organ calls
let CURRENT_TASK_LIFECYCLE_ORGANS_CLAIMED = false;
let TASK_LIFECYCLE_RUN_SEQ = 0;
let CURRENT_MATRIX_GOAL = null;      // executing Matrix feedback/society-mutation goal; never borrowed by benchmark lanes
let CANDIDATES = [];                // [{by, code}] proposed this round, consumed by the oracle
let REJECTED_CANDIDATE_ARTIFACTS = []; // admission-rejected drafts kept only as repair evidence; never graded
let WORKED_ASSIGNEES = new Set();   // distinct members that actually executed (trustworthy fan-out evidence)
let TRIANGULATED = false;           // per-task guard: the re_performer→red_teamer→reviewer triangulation runs ONCE
let WON_THIS_TASK = false;          // per-task guard (Change 2): once the early grade PROVED a win, stop re-grading every member (saves oracle cost + avoids success over-charge); a later member's win still saves while false
let IN_EARLY_CERTIFY = false;       // fast-path oracle mode: skip expensive fallback producers while grading incremental candidates
let CURRENT_GENERATION = 0;         // stamped into verified memories so cross-lineage memories coexist
let CURRENT_BRANCH_REF = "master";  // the population branch this org-instance is running on
let POP_RUN_SEQ = 0;                // unique git lineage run suffix; prevents child branch collisions across tasks

function beginTaskLifecycleOrgans(task) {
  const benchmark = String(task && task.benchmark || "task").toLowerCase().replace(/[^a-z0-9_.:-]+/g, "_");
  const taskId = String(task && (task.id || task.taskId || task.name || task._file) || "task").replace(/\.json$/i, "").replace(/[^a-zA-Z0-9_.:-]+/g, "_").slice(0, 160);
  const suffix = process.pid + ":" + (++TASK_LIFECYCLE_RUN_SEQ) + ":" + Date.now();
  CURRENT_TASK_LIFECYCLE_ORGANS = createTaskLifecycleOrganAdapters({
    task,
    runId: "omega-org:" + benchmark + ":" + taskId + ":" + suffix,
    treeId: "omega-task-tree:" + benchmark + ":" + taskId + ":" + suffix,
    team: TEAM_ID,
    appendAudit: appendOrgAudit,
  });
  CURRENT_TASK_LIFECYCLE_ORGANS_CLAIMED = false;
  return CURRENT_TASK_LIFECYCLE_ORGANS;
}

function ensureTaskLifecycleOrgans(task) {
  if (!CURRENT_TASK_LIFECYCLE_ORGANS || !CURRENT_TASK_LIFECYCLE_ORGANS.matchesTask(task) || CURRENT_TASK_LIFECYCLE_ORGANS_CLAIMED) beginTaskLifecycleOrgans(task);
  CURRENT_TASK_LIFECYCLE_ORGANS_CLAIMED = true;
  return CURRENT_TASK_LIFECYCLE_ORGANS;
}

function recordTaskLifecycleOrgan(organId, fact) {
  try {
    if (!CURRENT_TASK_LIFECYCLE_ORGANS) return false;
    CURRENT_TASK_LIFECYCLE_ORGANS.record(organId, fact);
    return true;
  } catch {
    return false;
  }
}
let INFRA_SKIP_THIS_TASK = null;     // provider/tool infra outage signal; prevents charging "no candidate" as a solve failure
let EXIT_AFTER_TASK_REASON = null;   // rotation safety path: exit only after the current ledger row is written
let CURRENT_TASK_ABORT_CONTROLLER = null; // per-task-cell abort signal: terminal oracle rows cancel live lead/delegate loops
let SWE_CLEAN_PATCH_QUEUED_TASK = null; // once run_command VERIFIES a SWE patch (tests pass in-image), later SWE workers stand down so the oracle can grade (applies-only patches do NOT trigger this)
let TB2_PASSING_CONTAINER_QUEUED_TASK = null; // once run_task_smoke queues a producer-verified TB2 work container, later TB2 workers stand down

function currentTaskAbortSignal() {
  return CURRENT_TASK_ABORT_CONTROLLER && CURRENT_TASK_ABORT_CONTROLLER.signal;
}

function currentTaskCellAborted() {
  const signal = currentTaskAbortSignal();
  return !!(signal && signal.aborted);
}

function abortCurrentTaskCell(reason) {
  const ac = CURRENT_TASK_ABORT_CONTROLLER;
  if (!ac || (ac.signal && ac.signal.aborted)) return false;
  try {
    ac.abort(new Error(String(reason || "task cell aborted")));
  } catch {
    try { ac.abort(); } catch {}
  }
  return true;
}

function requestPostLedgerExitAfterOracle(reason) {
  if (!envFlag(process.env, "OMEGA_ORG_EXIT_AFTER_ORACLE", false)) return false;
  const alreadyRequested = !!EXIT_AFTER_TASK_REASON;
  if (!EXIT_AFTER_TASK_REASON) {
    EXIT_AFTER_TASK_REASON = "probe exit after oracle: " + String(reason || "").replace(/\s+/g, " ").slice(0, 160);
  }
  abortCurrentTaskCell(EXIT_AFTER_TASK_REASON);
  return !alreadyRequested;
}

// ── SIGTERM DRAIN — a hot-restart/kill must not vaporize in-flight candidate work. ──
//   2026-07-02: ten external `restart-bench all` kills discarded 9 attempts on one swe task
//   (members had produced 4 candidate patches; the oracle never ran). On SIGTERM we checkpoint
//   the current task's candidates to the brain; the next activation of the SAME task salvages
//   them (runOrgOnTask restore below), so a drained attempt resumes at "grade/extend" instead
//   of "from scratch". The fleet side sends SIGTERM first and waits (restartBench drain).
// Per-LANE + per-shard (2026-07-03 review fix): shard numbers alone collided across lanes
// (two 0-of-N lanes overwrote each other's checkpoints on a simultaneous fleet-stop drain).
const FLEET_LANE_LABEL = String(process.env.OMEGA_ORG_BENCHMARK || process.env.OMEGA_ORG_SELECTED_BENCHMARKS || "all").toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 40) || "all";
const CANDIDATE_CHECKPOINT_FILE = process.env.OMEGA_ORG_CANDIDATE_CHECKPOINT || resolve(BRAIN, "task-candidate-checkpoint-" + FLEET_LANE_LABEL + "-" + String(process.env.OMEGA_BENCH_TEAM_ID || 0) + "-of-" + String(process.env.OMEGA_BENCH_TEAMS || 1) + ".json");
const CANDIDATE_CHECKPOINT_RESUME_TARGET = readCandidateCheckpointResumeTarget({ file: CANDIDATE_CHECKPOINT_FILE, env: process.env });
if (CANDIDATE_CHECKPOINT_RESUME_TARGET.ok || process.env.OMEGA_ORG_DEBUG === "1") {
  try {
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "candidate-checkpoint-resume-target",
      file: CANDIDATE_CHECKPOINT_FILE,
      ok: !!CANDIDATE_CHECKPOINT_RESUME_TARGET.ok,
      reason: CANDIDATE_CHECKPOINT_RESUME_TARGET.reason,
      benchmark: CANDIDATE_CHECKPOINT_RESUME_TARGET.benchmark,
      task: CANDIDATE_CHECKPOINT_RESUME_TARGET.taskId,
      candidateCount: CANDIDATE_CHECKPOINT_RESUME_TARGET.candidateCount || 0,
      verifiedCandidateCount: CANDIDATE_CHECKPOINT_RESUME_TARGET.verifiedCandidateCount || 0,
    });
  } catch {}
}
const WIN_PERSIST_CAP = (() => { const n = Number(process.env.OMEGA_ORG_WIN_PERSIST_CAP); return Number.isFinite(n) && n > 0 ? Math.max(50000, n) : 200000; })(); // verified-memory artifact cap; NaN-proof (a malformed env made slice(0, NaN) persist EMPTY artifacts)
let TASK_ATTEMPT_STORE = null;           // set when the benchmark loop opens the durable store; wall-exit paths record through it

// Checkpoint carries IDENTITY (2026-07-03 review fix): salvage must only restore candidates
// produced by the SAME lineage + source commit — rotation rebinds lineages across restarts,
// and crediting an oracle pass to a lineage whose code didn't produce the candidates corrupts
// the replication signal. Atomic write (tmp+rename): a checkpoint is durable state.
function sanitizeCandidateCheckpointCandidates(candidates = [], source = "candidate-checkpoint") {
  const accepted = [];
  const rejected = [];
  const list = Array.isArray(candidates) ? candidates.slice(0, 24) : [];
  for (const raw of list) {
    const c = raw && typeof raw === "object" ? { ...raw } : null;
    if (!c) continue;
    let admission = { accepted: true };
    try {
      admission = candidateAdmissionStatus(c);
    } catch (e) {
      admission = { accepted: false, reason: "checkpoint admission error: " + String(e && e.message ? e.message : e).slice(0, 180) };
    }
    if (admission && admission.accepted === false) {
      rejected.push({ candidate: c, admission });
      try { auditCandidateAdmissionRejected(c, admission, source); } catch {}
      try { rememberRejectedCandidateArtifact(c, admission, source); } catch {}
      continue;
    }
    accepted.push(c);
  }
  return { accepted, rejected };
}

function writeCandidateCheckpoint(context) {
  if (!(CURRENT_TASK && Array.isArray(CANDIDATES) && CANDIDATES.length)) return false;
  const sanitized = sanitizeCandidateCheckpointCandidates(CANDIDATES, "candidate-checkpoint-write:" + String(context || "unknown").slice(0, 80));
  if (sanitized.rejected.length) {
    CANDIDATES = sanitized.accepted;
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "candidate-checkpoint-sanitized",
        benchmark: CURRENT_TASK && CURRENT_TASK.benchmark,
        task: CURRENT_TASK && CURRENT_TASK.id,
        team: TEAM_ID,
        context,
        accepted: sanitized.accepted.length,
        rejected: sanitized.rejected.length,
        reasons: sanitized.rejected.slice(0, 8).map((r) => String(r.admission && r.admission.reason || "").slice(0, 180)),
      });
    } catch {}
  }
  if (!sanitized.accepted.length) {
    try { if (existsSync(CANDIDATE_CHECKPOINT_FILE)) unlinkSync(CANDIDATE_CHECKPOINT_FILE); } catch {}
    return 0;
  }
  const doc = {
    protocol: "omega-candidate-checkpoint/v1",
    ts: new Date().toISOString(),
    benchmark: CURRENT_TASK.benchmark,
    task: CURRENT_TASK.id,
    agentId: process.env.OMEGA_MATRIX_AGENT_ID || "",
    sourceCommit: process.env.OMEGA_MATRIX_SOURCE_COMMIT || "",
    context,
    candidates: sanitized.accepted.map((c) => ({ ...c })),
  };
  const tmp = CANDIDATE_CHECKPOINT_FILE + ".tmp-" + process.pid;
  writeFileSync(tmp, JSON.stringify(doc));
  renameSync(tmp, CANDIDATE_CHECKPOINT_FILE);
  return sanitized.accepted.length;
}
// CONTINUOUS checkpointing (2026-07-03 review fix): the SIGTERM handler cannot run while
// spawnSync/execFileSync blocks the event loop (docker grading takes minutes-to-hours), so a
// 45s drain window regularly expires into SIGKILL with nothing saved. Checkpoint on every
// candidate push instead — SIGKILL then loses at most the post-push delta.
function checkpointCandidatesBestEffort(context) {
  try { writeCandidateCheckpoint(context); } catch {}
}

function appendCandidateAuditSnapshot(source, acceptedCandidates = [], oracle = null) {
  try {
    if (!(CURRENT_TASK && Array.isArray(CANDIDATES) && CANDIDATES.length)) return false;
    const snapshot = buildCandidateAuditSnapshot({
      benchmark: CURRENT_TASK.benchmark,
      taskId: CURRENT_TASK.id,
      candidates: CANDIDATES,
      acceptedCandidates,
      oracle,
      source,
      maxCandidates: Number(process.env.OMEGA_ORG_CANDIDATE_AUDIT_MAX || 24),
      maxExcerptChars: Number(process.env.OMEGA_ORG_CANDIDATE_AUDIT_CHARS || 700),
    });
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "candidate-audit-snapshot",
      benchmark: CURRENT_TASK.benchmark,
      task: CURRENT_TASK.id,
      team: process.env.TEAM_ID || "0",
      snapshot,
    });
    return true;
  } catch {
    return false;
  }
}

function candidateOracleReadinessEnv(benchmark) {
  if (process.env.OMEGA_ORG_CANDIDATE_ORACLE_READINESS_FAIL_CLOSED != null) return process.env;
  if (!isHeavyRuntimeBenchmark(benchmark)) return process.env;
  return { ...process.env, OMEGA_ORG_CANDIDATE_ORACLE_READINESS_FAIL_CLOSED: "1" };
}

function appendCandidateOracleReadinessAudit(source, allCandidates = [], selectedCandidates = []) {
  try {
    if (!(CURRENT_TASK && Array.isArray(selectedCandidates) && selectedCandidates.length)) return null;
    const readiness = candidateOracleReadiness({
      benchmark: CURRENT_TASK.benchmark,
      candidates: allCandidates,
      selectedCandidates,
      env: candidateOracleReadinessEnv(CURRENT_TASK.benchmark),
    });
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "candidate-oracle-readiness",
      protocol: readiness.protocol,
      benchmark: CURRENT_TASK.benchmark,
      task: CURRENT_TASK.id,
      team: TEAM_ID,
      source,
      action: readiness.action,
      status: readiness.status,
      reason: readiness.reason,
      feedback: readiness.feedback,
      all: readiness.all,
      selected: readiness.selected,
    });
    if (process.env.OMEGA_ORG_DEBUG && readiness.action === "warn") {
      console.log("[omega-org] CANDIDATE-READINESS " + CURRENT_TASK.benchmark + " " + CURRENT_TASK.id + " status=" + readiness.status + " reason=" + readiness.reason);
    }
    return readiness;
  } catch (e) {
    try {
      appendOrgAudit({
        ts: new Date().toISOString(),
        kind: "candidate-oracle-readiness-error",
        benchmark: CURRENT_TASK && CURRENT_TASK.benchmark,
        task: CURRENT_TASK && CURRENT_TASK.id,
        team: TEAM_ID,
        source,
        reason: String(e && e.message ? e.message : e).slice(0, 240),
      });
    } catch {}
    return null;
  }
}
let DRAIN_EXIT_IN_PROGRESS = false;
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    if (DRAIN_EXIT_IN_PROGRESS) return;
    DRAIN_EXIT_IN_PROGRESS = true;
    try {
      const saved = writeCandidateCheckpoint("sigterm-drain");
      if (saved) {
        console.log("[omega-org] " + sig + " drain: checkpointed " + saved + " admitted candidate(s) for " + CURRENT_TASK.benchmark + " " + CURRENT_TASK.id + " — a future activation salvages them.");
      } else {
        console.log("[omega-org] " + sig + " drain: no admitted in-flight candidates to checkpoint.");
      }
      try { appendOrgAudit({ ts: new Date().toISOString(), kind: "sigterm-drain", benchmark: CURRENT_TASK && CURRENT_TASK.benchmark, task: CURRENT_TASK && CURRENT_TASK.id, team: process.env.TEAM_ID || "0", candidates: Array.isArray(CANDIDATES) ? CANDIDATES.length : 0 }); } catch {}
    } catch (e) {
      try { console.log("[omega-org] " + sig + " drain checkpoint failed: " + String(e && e.message).slice(0, 120)); } catch {}
    }
    process.exit(143);
  });
}
let TB2_SOCIETY_STAFFED_TASK = null;  // per-task guard (OMEGA_ORG_TB2_SOCIETY=1): the auto-staffed engineer→red_teamer→reviewer hand-off runs ONCE per tb2 task
let CELL_COMMITTEE_STAFFED_TASK = null; // per-task guard: dynamic committee auto-staffing fires once per task cell
let LAST_EARLY_GRADED_COUNT = 0;     // per-task watermark: early certify only re-runs when a new candidate appears

function matrixGoalById(goalId) {
  const id = String(goalId || "").trim();
  if (!id) return null;
  try {
    const state = loadJSON(GOALS_FILE, { goals: [] });
    return (Array.isArray(state.goals) ? state.goals : []).find((g) => String(g && g.id || "").trim() === id) || null;
  } catch {
    return null;
  }
}

function currentExecutingMatrixGoal() {
  if (!MATRIX_V2 || !(CURRENT_TASK && CURRENT_TASK.benchmark === "matrix")) return null;
  const currentId = String(CURRENT_TASK.id || "").trim();
  if (CURRENT_MATRIX_GOAL && (!currentId || String(CURRENT_MATRIX_GOAL.id || "").trim() === currentId)) return CURRENT_MATRIX_GOAL;
  return matrixGoalById(currentId);
}

function currentExecutingMatrixGoalId() {
  const goal = currentExecutingMatrixGoal();
  return goal && goal.id ? String(goal.id) : "";
}
let EARLY_CERTIFY_IN_FLIGHT = false;  // guard candidate-tool-triggered early certify from re-entering itself
let TRIANGULATION_IN_FLIGHT = false;  // guard candidate-tool-triggered triangulation from recursive tool proposals
let CANDIDATE_POSTPROCESS_PROMISE = null; // adapter candidate verification/triangulation, awaited before blocking oracle graders
let CANDIDATE_POSTPROCESS_DEFERRED = false; // committee roles queued drafts; process them only at certification boundary
let CANDIDATE_POSTPROCESS_LAST_DEFER_KEY = "";
let CURRENT_DELEGATE_SHARED_TOOLS = []; // latest active member tool surface; lets committee proof reuse run_task_smoke/run_command
let COMMITTEE_PRODUCER_PROOF_PROMISE = null; // public producer-smoke proof launched while committee members are still working
let COMMITTEE_PRODUCER_PROOF_IN_FLIGHT = false;
let COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT = 0;
let COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY = "";
let COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE = null;
let TASK_DISPOSERS = [];             // adapter resources that must survive member cleanup until after task-level oracle grading
const ARC_RUNPY_SEEN = new Map();     // per-task/member last def solve seen in run_python, including train-failing attempts
const { afterCandidateQueued, awaitCandidatePostprocessBeforeOracle, clearCellCommitteeRuntime, currentProducerProofTool, deferTaskDispose, drainTaskDisposers, exitOnFinalizerTimeoutEnabled, exitOnMemberWallEnabled, isMemberWallCaptureText, maybeEarlyCertifyQueuedCandidate, maybeTriangulateQueuedCandidate, rotationFinalizerTimeoutAction, rotationMemberWallExitAfterLedger, rotationMemberWallImmediateExit, rotationMemberWallNoCandidateAction, scheduleAfterCandidateQueued, scheduleCommitteeProducerProofIfNeeded, setCellCommitteeRuntimePhase } = createCandidatePostprocessRuntime({
  MATRIX_V2,
  TEAM_ID,
  _withTimeout,
  appendOrgAudit,
  candidatePostprocessDecision,
  candidateProducerProofBackoffDecision,
  candidateProducerProofPostprocessDecision,
  candidateTriangulationDispatchDecision,
  isHeavyRuntimeBenchmark,
  resolve,
  rotationRuntimeFailurePolicy,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CANDIDATE_POSTPROCESS_DEFERRED() { return CANDIDATE_POSTPROCESS_DEFERRED; },
  set CANDIDATE_POSTPROCESS_DEFERRED(value) { CANDIDATE_POSTPROCESS_DEFERRED = value; },
  get CANDIDATE_POSTPROCESS_LAST_DEFER_KEY() { return CANDIDATE_POSTPROCESS_LAST_DEFER_KEY; },
  set CANDIDATE_POSTPROCESS_LAST_DEFER_KEY(value) { CANDIDATE_POSTPROCESS_LAST_DEFER_KEY = value; },
  get CANDIDATE_POSTPROCESS_PROMISE() { return CANDIDATE_POSTPROCESS_PROMISE; },
  set CANDIDATE_POSTPROCESS_PROMISE(value) { CANDIDATE_POSTPROCESS_PROMISE = value; },
  get COMMITTEE_PRODUCER_PROOF_IN_FLIGHT() { return COMMITTEE_PRODUCER_PROOF_IN_FLIGHT; },
  set COMMITTEE_PRODUCER_PROOF_IN_FLIGHT(value) { COMMITTEE_PRODUCER_PROOF_IN_FLIGHT = value; },
  get COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY() { return COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY; },
  set COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY(value) { COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY = value; },
  get COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT() { return COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT; },
  set COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT(value) { COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT = value; },
  get COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE() { return COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE; },
  set COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE(value) { COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE = value; },
  get COMMITTEE_PRODUCER_PROOF_PROMISE() { return COMMITTEE_PRODUCER_PROOF_PROMISE; },
  set COMMITTEE_PRODUCER_PROOF_PROMISE(value) { COMMITTEE_PRODUCER_PROOF_PROMISE = value; },
  get CURRENT_ACTIVE_ROLE_SPEC() { return CURRENT_ACTIVE_ROLE_SPEC; },
  set CURRENT_ACTIVE_ROLE_SPEC(value) { CURRENT_ACTIVE_ROLE_SPEC = value; },
  get CURRENT_CELL_COMMITTEE() { return CURRENT_CELL_COMMITTEE; },
  set CURRENT_CELL_COMMITTEE(value) { CURRENT_CELL_COMMITTEE = value; },
  get CURRENT_CELL_COMMITTEE_RUNTIME() { return CURRENT_CELL_COMMITTEE_RUNTIME; },
  set CURRENT_CELL_COMMITTEE_RUNTIME(value) { CURRENT_CELL_COMMITTEE_RUNTIME = value; },
  get CURRENT_DELEGATE_SHARED_TOOLS() { return CURRENT_DELEGATE_SHARED_TOOLS; },
  set CURRENT_DELEGATE_SHARED_TOOLS(value) { CURRENT_DELEGATE_SHARED_TOOLS = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get EARLY_CERTIFY_IN_FLIGHT() { return EARLY_CERTIFY_IN_FLIGHT; },
  set EARLY_CERTIFY_IN_FLIGHT(value) { EARLY_CERTIFY_IN_FLIGHT = value; },
  get EXIT_AFTER_TASK_REASON() { return EXIT_AFTER_TASK_REASON; },
  set EXIT_AFTER_TASK_REASON(value) { EXIT_AFTER_TASK_REASON = value; },
  get IN_EARLY_CERTIFY() { return IN_EARLY_CERTIFY; },
  set IN_EARLY_CERTIFY(value) { IN_EARLY_CERTIFY = value; },
  get LAST_EARLY_GRADED_COUNT() { return LAST_EARLY_GRADED_COUNT; },
  set LAST_EARLY_GRADED_COUNT(value) { LAST_EARLY_GRADED_COUNT = value; },
  get TASK_ABORT_LEDGER_IN_PROGRESS() { return TASK_ABORT_LEDGER_IN_PROGRESS; },
  set TASK_ABORT_LEDGER_IN_PROGRESS(value) { TASK_ABORT_LEDGER_IN_PROGRESS = value; },
  get TASK_DISPOSERS() { return TASK_DISPOSERS; },
  set TASK_DISPOSERS(value) { TASK_DISPOSERS = value; },
  get TRIANGULATED() { return TRIANGULATED; },
  set TRIANGULATED(value) { TRIANGULATED = value; },
  get TRIANGULATION_IN_FLIGHT() { return TRIANGULATION_IN_FLIGHT; },
  set TRIANGULATION_IN_FLIGHT(value) { TRIANGULATION_IN_FLIGHT = value; },
  get WON_THIS_TASK() { return WON_THIS_TASK; },
  set WON_THIS_TASK(value) { WON_THIS_TASK = value; },
  get verifyNode() { return verifyNode; },
  set verifyNode(value) { verifyNode = value; },
  get ORACLES() { return ORACLES; },
  get ROSTER_IDS() { return ROSTER_IDS; },
  get hasProducerVerifiedCandidateFor() { return hasProducerVerifiedCandidateFor; },
  get runCandidateArtifactRepairBeforeOracle() { return runCandidateArtifactRepairBeforeOracle; },
  get runProducerProofAutoSmokeForCurrentCandidates() { return runProducerProofAutoSmokeForCurrentCandidates; },
  get runTriangulation() { return runTriangulation; },
  get toolNameOfDef() { return toolNameOfDef; },
});

const { _tb2CurrentWorkContainer, auditCandidateAdmissionRejected, candidateAdmissionStatus, demoteSweCandidateAfterProducerProofFailure, hasProducerVerifiedCandidateFor, promoteSweProducerProofEvidence, pushCandidate, queueAdapterCandidate, rememberRejectedCandidateArtifact, tb2CandidateSemanticWeak, tb2WorkContainerArtifactProof, tb2WorkContainerExists } = createCandidateRuntime({
  TEAM_ID,
  appendOrgAudit,
  candidatePatchNonvacuity,
  checkpointCandidatesBestEffort,
  execFileSync,
  safeTb2ArtifactPath,
  scheduleAfterCandidateQueued,
  sweProducerProofDemotionDecision,
  tb2WorkContainerSemanticQuality,
  tb2WorkContainerSemanticWeak,
  workContainerArtifactProof,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get REJECTED_CANDIDATE_ARTIFACTS() { return REJECTED_CANDIDATE_ARTIFACTS; },
  set REJECTED_CANDIDATE_ARTIFACTS(value) { REJECTED_CANDIDATE_ARTIFACTS = value; },
  get SWE_CLEAN_PATCH_QUEUED_TASK() { return SWE_CLEAN_PATCH_QUEUED_TASK; },
  set SWE_CLEAN_PATCH_QUEUED_TASK(value) { SWE_CLEAN_PATCH_QUEUED_TASK = value; },
  get TB2_PASSING_CONTAINER_QUEUED_TASK() { return TB2_PASSING_CONTAINER_QUEUED_TASK; },
  set TB2_PASSING_CONTAINER_QUEUED_TASK(value) { TB2_PASSING_CONTAINER_QUEUED_TASK = value; },
  get currentSwePatchApplyStatus() { return currentSwePatchApplyStatus; },
  get currentSwePatchPathStatus() { return currentSwePatchPathStatus; },
  get currentSwePatchQualityStatus() { return currentSwePatchQualityStatus; },
});

const { maybeRunLineageMemberBridge } = createLineageWorkerRuntime({
  BRAIN,
  CANDIDATE,
  CORE_ROOT,
  CTX,
  DEFAULT_SOCIETY_MEMBER_ORDER,
  MATRIX_LINEAGE_ROSTER,
  THIS_FILE,
  afterCandidateQueued,
  appendOrgAudit,
  buildLineageWorkerPayload,
  execFileP,
  lineageExecutionPolicy,
  lineageForMember,
  lineageWorkerCwd,
  lineageWorkerEnv,
  mkdtempSync,
  parseLineageWorkerStdout,
  queueAdapterCandidate,
  resolve,
  rmSync,
  shouldDispatchLineageMember,
  tmpdir,
  writeFileSync,
}, {
  get CURRENT_ACTIVE_ROLE_SPEC() { return CURRENT_ACTIVE_ROLE_SPEC; },
  set CURRENT_ACTIVE_ROLE_SPEC(value) { CURRENT_ACTIVE_ROLE_SPEC = value; },
  get SOL_DIR() { return SOL_DIR; },
  get WORKED_ASSIGNEES() { return WORKED_ASSIGNEES; },
  set WORKED_ASSIGNEES(value) { WORKED_ASSIGNEES = value; },
  get meshBus() { return meshBus; },
  set meshBus(value) { meshBus = value; },
  get roster() { return roster; },
});
const { arcRunpyKey, isInfraProviderError, lastArcRunPySolve, markArcRunPyTrainPass, rememberArcRunPy, roundHasMemorySeededCandidate } = createCandidateMemoryRuntime({
  ARC_RUNPY_SEEN,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
});
// ── FORGE COUNTER ATTRIBUTION (#5 fix: forged-tool successes/failures were stuck at 0 → no prune signal,
//    which is WHY a poison tool survived). USED_FORGED_THIS_TASK records which forged tools the members
//    actually CALLED this task; verifyNode then attributes the EXECUTION-GROUNDED oracle verdict to that set
//    (oracle = the file's truth, not "execute didn't throw"). recordToolOutcome does a fresh read-modify-write
//    of the on-disk record so two teams incrementing the SAME tool both compound (the forge save() wrapper is
//    last-writer-wins by NAME — it protects other tools' records but loses a concurrent same-tool increment).
let USED_FORGED_THIS_TASK = new Set();   // names of forged tools invoked this task (attributed by the oracle verdict)
const { memberReliability, mentorGuidanceFor, recordMemberOutcome, recordToolOutcome } = createMemberReliabilityRuntime({
  SMOKE,
  core,
  forgeStore,
}, {
  get ROLE_DEFS() { return ROLE_DEFS; },
  get roster() { return roster; },
});
const SOL_DIR = process.env.OMEGA_SOL_DIR || resolve(CTX, "omega-org");
mkdirSync(SOL_DIR, { recursive: true });

const ex = (o) => { const c = o?.content; return typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("") : ""; };
const { auditToolResultSummary, hasGradableCandidateFor, ownTeamLogTailForTask, renderToolResultsForFinalizer, roleCandidateCountSince, runOutputToolNames, runOutputUsedTool, shouldForceFinalizeSubtask, toolResultsHaveAnswerSignal } = createWorkerResultRuntime({
  BRAIN,
  CTX,
  MATRIX_V2,
  TEAM_ID,
  appendFileSync,
  isLikelyTb2ScriptArtifact,
  readFileSync,
  resolve,
  tb2CandidateSemanticWeak,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get normalizeRoleId() { return normalizeRoleId; },
});

// Isolated, CLEAN subprocess execution of a def solve(grid) program over a list of grids
// (reuses arc-max's runProg pattern + the sandbox preamble; NOT the members' kernel).
const { runArcDeterministicPreflight, runArcPreflightCodegen, runProg } = createArcPreflightRuntime({
  ARC_EXEC,
  ARC_EXEC_CHILD_SECS,
  ARC_EXEC_MS,
  MODEL,
  PY,
  SANDBOX,
  SOL_DIR,
  _withTimeout,
  arcDeterministicCandidates,
  ex,
  execFileP,
  extractCode,
  extractSolveProgram,
  provider,
  queueAdapterCandidate,
  runAgentBounded,
  traceSink,
  unlinkSync,
  writeFileSync,
}, {
  get verifyNode() { return verifyNode; },
  set verifyNode(value) { verifyNode = value; },
  get withOmegaMemberMemory() { return withOmegaMemberMemory; },
});

// ── THE ORACLE ROUTER ─────────────────────────────────────────────────────────
// Route each sub-task to its EXECUTION-GROUNDED oracle. ARC executes def solve(grid).
// GAIA uses exact-match grading. SWE uses the SWE-bench container verifier.
// test-exec. FINANCE = official Vals import, else the opt-in numeric proxy vs the rubric's figures (NOT model-graded).
// The graders are OWNED by the governor, never written by the society — no self-certification. Since C3b step 2a the
// ARC, GAIA and finance decisions run in the grading service (GRADING above): the router sends it the executed outputs
// or the shaped answers and the task's reference handle; the service holds the reference data and decides.
const _latestAnswer = (candidates) => [...candidates].reverse().find((c) => c.answer != null);
const _latestPatch = (candidates) => [...candidates].reverse().find((c) => c.patch != null);
// ── NO-GOLD model-graded oracle (interim, organ for the non-execution path) ───────────────────────────
//    For GAIA/finance/qualitative tasks with NO ground-truth gold there is nothing to EXECUTE against, so
//    instead of skipping (or rubber-stamping any non-empty answer) we route the answer through an INDEPENDENT,
//    skeptical model verifier (createModelAdversarialVerifier — its default skeptic prompt defaults to WRONG
//    under uncertainty). FAIL-CLOSED: the verifier is built with onError:"block", and we only return ok:true
//    on an explicit accept (VERDICT: CORRECT); any error / uncertain / missing-provider ⇒ withheld (skipped),
//    never a fake pass. This touches ONLY the no-gold branch — the execution-oracle path is unchanged.
const { ORACLES, gateCandidates } = createCandidateGatingRuntime({
  ADAPTERS,
  BRAIN,
  SMOKE,
  SOURCE_ROOT,
  _latestAnswer,
  _latestPatch,
  acceptanceConstraintsForProfile,
  acceptanceGate,
  appendFileSync,
  arcPredictionProgram,
  createModelAdversarialVerifier,
  createOracleRouter,
  dirname,
  existsSync,
  grading: GRADING,
  isGradingUnavailable,
  mkdirSync,
  provider,
  readFileSync,
  runAgentBounded,
  runProg,
  writeFileSync,
}, {
  get INFRA_SKIP_THIS_TASK() { return INFRA_SKIP_THIS_TASK; },
  set INFRA_SKIP_THIS_TASK(value) { INFRA_SKIP_THIS_TASK = value; },
  get IN_EARLY_CERTIFY() { return IN_EARLY_CERTIFY; },
  set IN_EARLY_CERTIFY(value) { IN_EARLY_CERTIFY = value; },
  get _arcTtaGem() { return _arcTtaGem; },
  set _arcTtaGem(value) { _arcTtaGem = value; },
  get arcMaxPredict() { return arcMaxPredict; },
  set arcMaxPredict(value) { arcMaxPredict = value; },
  get briefText() { return briefText; },
  get withOmegaMemberMemory() { return withOmegaMemberMemory; },
});

// ── MEMBER TOOLS ──────────────────────────────────────────────────────────────
// Real tools so members do real work: run_python on a PERSISTENT kernel, propose_solution
// (the oracle channel), and forge_tool (persists to the shared forge store → compounds).
const { createPyKernel } = await import(RUNS + "/py-kernel.mjs");

const { makeRunPython } = createArcPythonRuntime({
  ARC_EXEC_MS,
  SOL_DIR,
  afterCandidateQueued,
  delegateMissingArtifactFeedback,
  extractSolveProgram,
  hasGradableCandidateFor,
  heavyRuntimeWallMs,
  isHeavyRuntimeBenchmark,
  markArcRunPyTrainPass,
  queueAdapterCandidate,
  rememberArcRunPy,
  runProg,
  tool,
  writeFileSync,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
});

// propose_solution — THE candidate→oracle channel. Appends the candidate to CANDIDATES;
// verifyNode's oracle reads + EXECUTES it. (Module-level store; per-task file mirror for audit.)
const proposeSolution = tool({
  name: "propose_solution",
  description: "Propose a candidate for the CURRENT task. ARC → `code` (full `def solve(grid)`). GAIA/Finance → `answer` (the final answer text/number, exactly in the asked format). SWE → `patch` (a unified diff). TB2 → `answer` (the command/script) or `patch`. An EXECUTION-GROUNDED oracle RUNS/CHECKS it against ground truth — propose your BEST; the verified one wins.",
  inputSchema: { code: "string", answer: "string", patch: "string", note: "string" },
  execute: async ({ code, answer, patch, note }, ctx) => {
    const by = (ctx && (ctx.callerId || ctx.memberName || (ctx.agent && (ctx.agent.id || ctx.agent.name)))) || "member";
    const noteS = String(note || "").slice(0, 200);
    // BUG A FIX — ARC CODE-PRECEDENCE: Gemini routinely emits BOTH `answer` and `code` for an ARC task; the old
    // order graded `answer` FIRST and SILENTLY DROPPED the real `def solve(grid)` (no cand_*.py written → the ARC
    // oracle at ~480, which needs code, never saw it → 0 wins). For ARC, if `code` carries a `def solve`, take the
    // CODE branch even when `answer` is also populated. Non-ARC behavior is unchanged (answer-first preserved).
    const _src = extractSolveProgram(String(code || "")) || String(code || "");
    if (CURRENT_TASK && CURRENT_TASK.benchmark === "arc" && /def\s+solve/.test(_src)) {
      const n = pushCandidate({ by, code: _src, note: noteS });
      try { writeFileSync(SOL_DIR + "/cand_" + n + ".py", _src); } catch {}
      await afterCandidateQueued("propose_solution");
      return { accepted: true, candidateCount: n, message: "Candidate queued for the execution oracle." };
    }
    if (CURRENT_TASK && (CURRENT_TASK.benchmark === "swe" || CURRENT_TASK.benchmark === "tb2") && patch != null && String(patch).trim()) {
      const q = queueAdapterCandidate({ by, patch: String(patch), note: noteS }, { postprocess: false, source: "propose_solution" });
      if (!(q && q.accepted)) return { accepted: false, reason: q && q.reason || "patch rejected by candidate admission", candidateCount: CANDIDATES.length };
      const n = q.candidateCount || CANDIDATES.length;
      await afterCandidateQueued("propose_solution");
      return { accepted: true, candidateCount: n, message: "Patch queued for the oracle." };
    }
    if (answer != null && String(answer).trim()) { const n = pushCandidate({ by, answer: String(answer).trim(), note: noteS }); await afterCandidateQueued("propose_solution"); return { accepted: true, candidateCount: n, message: "Answer queued for the oracle." }; }
    if (patch != null && String(patch).trim()) {
      const q = queueAdapterCandidate({ by, patch: String(patch), note: noteS }, { postprocess: false, source: "propose_solution" });
      if (!(q && q.accepted)) return { accepted: false, reason: q && q.reason || "patch rejected by candidate admission", candidateCount: CANDIDATES.length };
      const n = q.candidateCount || CANDIDATES.length;
      await afterCandidateQueued("propose_solution");
      return { accepted: true, candidateCount: n, message: "Patch queued for the oracle." };
    }
    const src = _src;
    if (!/def\s+solve/.test(src)) return { accepted: false, reason: "provide `answer` (GAIA/Finance), `patch` (SWE), or `code` = def solve(grid) (ARC)" };
    const n = pushCandidate({ by, code: src, note: noteS });
    try { writeFileSync(SOL_DIR + "/cand_" + n + ".py", src); } catch {}
    await afterCandidateQueued("propose_solution");
    return { accepted: true, candidateCount: n, message: "Candidate queued for the execution oracle." };
  },
});

// propose_source_patch — source self-improvement without hot-editing the live
// runner. The society may propose a unified diff; the matrix layer applies it
// in a child Git worktree, runs syntax gates, commits a child branch, and writes
// lineage evidence. Promotion still requires matrix approval/restart.
const { proposeSourcePatchTool, askMatrixTool, matrixVerdictTool, matrixCloseFeedbackTool } = createMatrixMemberTools({
  BRAIN,
  CTX,
  GOALS_FILE,
  LIVE_REPO,
  MATRIX_ESCALATIONS,
  MATRIX_V2,
  SOURCE_LINEAGE_LEDGER,
  TEAM_ID,
  appendEditPattern,
  appendFileSync,
  appendOrgAudit,
  buildEditPatternRecord,
  buildRepoAnchoredEditDiff,
  buildRepoFileReplacementDiff,
  closeMatrixGoals,
  createHash,
  currentExecutingMatrixGoal,
  currentExecutingMatrixGoalId,
  dirname,
  findOpenMatrixQuestion,
  holdMatrixGoalForQuestion,
  isMatrixGoalTerminalStatus,
  loadEditPatterns,
  loadJSON,
  loadJSONL,
  matrixSourceActuationCloseBlock,
  mkdirSync,
  mutateGoalsState,
  planSourceRepair,
  proposeSourcePatch,
  recordRejectedSourcePatch,
  renderEditPatternHints,
  renderSourceEditContractContext,
  renderSourceRepairPrompt,
  resolve,
  tool,
}, {
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
});

// forge_tool — NOW REAL. createForgeTool wraps the RuntimeToolForge: the model supplies a
// {capability, reason}, the ENGINE writes the code + self-tests, EXECUTES them out-of-band, and
// adopts ONLY on green (no self-reported pass). The forge is constructed per task in runOrgOnTask
// (so it loads the persisted store fresh + recompiles prior tools); the model-callable tool below
// delegates to the live `forge`. FORGED_THIS_ROUND tracks the net-new ADOPTED tools this round via
// the registeredTools() name-set delta (used by the population mutate() + ledger).
let FORGED_THIS_ROUND = [];
function makeForgeTool() {
  if (forge) {
    const base = createForgeTool({ forge });
    const execute = base.execute.bind(base);
    return {
      ...base,
      execute: async (input) => {
        const quarantined = _forgeGapQuarantine(input);
        if (quarantined) {
          const out = {
            ok: false,
            adopted: false,
            forgesUsed: forge && forge.forgesUsed != null ? forge.forgesUsed : 0,
            quarantined: true,
            message: "forge_tool: rejected capability before codegen (" + quarantined + ").",
            hint: "Use existing benchmark tools, run_python, or a pure parser/calculator tool that accepts all data as input."
          };
          try {
            console.log("[FORGE_QUARANTINE] benchmark=" + (CURRENT_TASK && CURRENT_TASK.benchmark || "?") +
              " task=" + (CURRENT_TASK && CURRENT_TASK.id || "?") +
              " capability=" + JSON.stringify(String(input && input.capability || "").slice(0, 160)) +
              " reason=" + JSON.stringify(quarantined));
          } catch {}
          return out;
        }
        const out = await execute(input);
        try {
          console.log("[FORGE] benchmark=" + (CURRENT_TASK && CURRENT_TASK.benchmark || "?") +
            " task=" + (CURRENT_TASK && CURRENT_TASK.id || "?") +
            " capability=" + JSON.stringify(String(input && input.capability || "").slice(0, 120)) +
            " adopted=" + (!!(out && out.adopted)) +
            " ok=" + (!!(out && out.ok)) +
            " used=" + (out && out.forgesUsed != null ? out.forgesUsed : "?") +
            (out && out.message ? " message=" + JSON.stringify(String(out.message).slice(0, 180)) : "") +
            (out && out.hint ? " hint=" + JSON.stringify(String(out.hint).slice(0, 180)) : ""));
        } catch {}
        return out;
      },
    };
  }
  return tool({
    name: "forge_tool",
    description: "Forge a reusable tool (engine writes + tests the code). Provide a `capability` (short verb phrase) and a `reason`.",
    inputSchema: { capability: "string", reason: "string" },
    execute: async () => ({ ok: false, message: "forge engine not initialised this round" }),
  });
}

// ── ROLES / CANDIDATES (the org's members — the tree groups them into sub-societies) ──
// Generalised from the bridge's roster, mission-framed. The verification triad (reviewer /
// re_performer / red_teamer) is guaranteed present so verification is built in by construction.
const ROLE_DEFS = {
  lead: { name: "Lead", capabilities: "decomposition, coordination", mandate: "You LEAD this team. Decompose the task into the role pipeline (analyst→engineer→re_performer→red_teamer→reviewer), announce the plan on the mesh, and INTEGRATE the members' work into ONE best-verified proposed solution. Each role is a DISTINCT member performing its own role — your job is to coordinate them, not to do every role yourself." },
  analyst: { name: "Pattern Analyst", capabilities: "ARC pattern analysis", mandate: "ANALYZE the ARC train pairs with run_python (shapes, colors, symmetry, objects, tiling, recoloring, cropping). State the transformation HYPOTHESIS precisely on the mesh, then hand it to the engineer." },
  engineer: { name: "Engineer", capabilities: "program synthesis", mandate: "WRITE `def solve(grid)` that reproduces EVERY train output. Test it with run_python against all train pairs. CRITICAL: BEFORE your turn ends you MUST call propose_solution with your CURRENT BEST `def solve(grid)` — EVEN IF it does not yet pass all train pairs. A best-effort candidate that the oracle grades is infinitely better than no candidate. Forge a reusable tool if a sub-routine (e.g. symmetry, object extraction) would help future tasks." },
  re_performer: { name: "Re-performer", capabilities: "orthogonal re-derivation", mandate: "Independently RE-DERIVE the transformation by a DIFFERENT method than the engineer (do not trust their hypothesis). BEFORE your turn ends you MUST call propose_solution with your OWN best `def solve(grid)` via propose_solution, even if imperfect — orthogonality + a graded candidate is the point." },
  red_teamer: { name: "Red-teamer", capabilities: "adversarial refutation", mandate: "Try to REFUTE any proposed solution: does it overfit the train pairs? would it fail a held-out test? Find a train pair it breaks. Report the specific counterexample on the mesh so the engineer fixes it." },
  reviewer: { name: "Reviewer", capabilities: "ground-truth verification", mandate: "VERIFY the best candidate actually reproduces ALL train outputs by running it. Make sure the team's FINAL proposed solution is the best-verified one. Do not accept an unverified claim of done." },
};
const ROSTER_IDS = ["lead", "analyst", "engineer", "re_performer", "red_teamer", "reviewer"];
const candidates = ROSTER_IDS.map((id, idx) => ({ id, name: ROLE_DEFS[id].name, capabilities: ROLE_DEFS[id].capabilities, mandate: ROLE_DEFS[id].mandate, kind: idx === 0 ? "manager" : "member" }));
// FRAMEWORK STAFFING: pass our REAL roster as options.roles (the core defaults to 3 generic roles → keyword-mismatch
// → all-zero-fit tie → everything collapses to the lead). With matching role names, formSociety assigns each candidate
// to its role and resolveOwner routes each role-labelled subtask to its DISTINCT member. (Staffing stays in the core.)
const ROSTER_ROLES = ROSTER_IDS.map((id) => ({ name: id, description: ROLE_DEFS[id].name + " — " + ROLE_DEFS[id].capabilities, required: id === "lead" || id === "engineer" }));
const mandateById = new Map(candidates.map((c) => [c.id, c.mandate]));
const roster = candidates.map((c) => c.id);

const { curiosityHintFor, emitSocietyGenomeRuntimeAudit, mandateFor, normalizeRoleId, observeCuriosityTurn } = createSocietyGenomeRuntime({
  MATRIX_AGENT_ID,
  MATRIX_LINEAGE_ROSTER,
  ROLE_DEFS,
  TEAM_ID,
  appendOrgAudit,
  buildSocietyGenome,
  core,
  mandateById,
  roster,
  scoreSocietyGenomeCredit,
  societyTraceEvent,
  stableKeyHash,
  validateSocietyGenome,
}, {
  get CURRENT_ACTIVE_ROLE_SPEC() { return CURRENT_ACTIVE_ROLE_SPEC; },
  set CURRENT_ACTIVE_ROLE_SPEC(value) { CURRENT_ACTIVE_ROLE_SPEC = value; },
  get CURRENT_BRANCH_REF() { return CURRENT_BRANCH_REF; },
  set CURRENT_BRANCH_REF(value) { CURRENT_BRANCH_REF = value; },
  get CURRENT_GENERATION() { return CURRENT_GENERATION; },
  set CURRENT_GENERATION(value) { CURRENT_GENERATION = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get forge() { return forge; },
  set forge(value) { forge = value; },
});

// ── THE MESH (createSocietyMeshBus; we HOLD the reference, pass via runtimeOptions —
//    do NOT set options.mesh.enabled, which would create an internal bus and hide our traffic). ──
let meshBus = createSocietyMeshBus({ roster });  // P28: `let` so it can be recreated per task (was `const` → messages leaked across tasks)

const { broadcastRoleFinding, delegateTaskBrief, makeRoleMeshTools, meshInboxSummary, sendTaskCellMeshMessages, withOmegaMemberMemory } = createSocietyMeshRuntime({
  LIVE_REPO,
  TEAM_ID,
  appendOmegaDesignContextToInstructions,
  appendOrgAudit,
  arcVisibleTaskPrompt,
  buildOmegaDesignContext,
  normalizeRoleId,
  persistOrgMeshSnapshot,
  recordTaskLifecycleOrgan,
  roster,
  summarizeTaskCellMeshPlan,
  tool,
}, {
  get CURRENT_ACTIVE_ROLE_SPEC() { return CURRENT_ACTIVE_ROLE_SPEC; },
  set CURRENT_ACTIVE_ROLE_SPEC(value) { CURRENT_ACTIVE_ROLE_SPEC = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get meshBus() { return meshBus; },
  set meshBus(value) { meshBus = value; },
  get briefText() { return briefText; },
  get withArtifactProgressReliability() { return withArtifactProgressReliability; },
});

const { executeToolDef, proofDelegateToolset, toolNameOfDef, withArtifactProgressReliability, wrapToolsWithArtifactProgressGuard, wrapToolsWithProducerProofDelegateDiscipline, wrapToolsWithToolForgePreflight, wrapToolsWithToolForgeWitness } = createWorkerToolWrappers({
  TEAM_ID,
  agent,
  appendOrgAudit,
  appendToolForgeWitness,
  artifactProgressGuardDecision,
  classifyArtifactProgressTool,
  createProducerProofDelegateDisciplineState,
  createToolForgePreflightState,
  observeProducerProofDelegateToolCall,
  observeToolForgePreflightCall,
  observeToolForgePreflightResult,
  producerProofDelegateDisciplineAuditRow,
  toolForgePreflightAuditRow,
}, {

});

const { queueDelegateArtifactCandidate, queueTb2RoleWorkContainer, runCandidateArtifactRepairBeforeOracle, runDelegateArtifactFinalizer } = createDelegateArtifactRuntime({
  ADAPTERS,
  ENV,
  MODEL,
  SOL_DIR,
  TEAM_ID,
  _tb2CurrentWorkContainer,
  appendOrgAudit,
  candidateArtifactRepairDecision,
  candidateArtifactRepairSpec,
  composeAbortSignal,
  createSweToolBackedArtifactProgressState,
  currentTaskAbortSignal,
  deferTaskDispose,
  delegateFinalizerSpec,
  delegateTaskBrief,
  ex,
  extractAnswer,
  extractExplicitAnswer,
  extractPatch,
  extractSolveProgram,
  extractTb2ScriptArtifact,
  hasProducerVerifiedCandidateFor,
  isHeavyRuntimeBenchmark,
  ownTeamLogTailForTask,
  proposeSolution,
  provider,
  queueAdapterCandidate,
  recordSweToolBackedArtifactToolCall,
  renderSweToolBackedArtifactPrompt,
  renderSweToolBackedRepairPrompt,
  runAgentBounded,
  runArtifactFinalizer,
  runOutputUsedTool,
  summarizeSweToolBackedArtifactProgressState,
  sweToolBackedArtifactBudget,
  sweToolBackedArtifactDecision,
  sweToolBackedArtifactOutcome,
  sweToolBackedArtifactTerminalBlock,
  sweToolBackedArtifactToolPolicy,
  sweToolBackedArtifactToolResultFailed,
  sweToolBackedRepairDecision,
  tb2WorkContainerArtifactProof,
  tool,
  toolNameOfDef,
  traceSink,
  withOmegaMemberMemory,
  writeFileSync,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get REJECTED_CANDIDATE_ARTIFACTS() { return REJECTED_CANDIDATE_ARTIFACTS; },
  set REJECTED_CANDIDATE_ARTIFACTS(value) { REJECTED_CANDIDATE_ARTIFACTS = value; },
  get currentBestSweCommitteePatch() { return currentBestSweCommitteePatch; },
  get getTok() { return getTok; },
  set getTok(value) { getTok = value; },
});

const { repairSemanticWeakTb2ProducerProof, runProducerProofAutoSmokeForCurrentCandidates, tb2ProducerProofSemanticWeak } = createProducerProofRuntime({
  TEAM_ID,
  _tb2CurrentWorkContainer,
  appendOrgAudit,
  buildSweAutoSmokeProofCommand,
  buildTb2AutoSmokeProofCommands,
  currentProducerProofTool,
  currentTaskCellAborted,
  demoteSweCandidateAfterProducerProofFailure,
  envFlag,
  executeToolDef,
  hasProducerVerifiedCandidateFor,
  planTaskCellMeshMessages,
  producerProofObligationDecision,
  producerProofOutcomeDecision,
  producerProofRuntimePlan,
  promoteSweProducerProofEvidence,
  runCandidateArtifactRepairBeforeOracle,
  sendTaskCellMeshMessages,
  setCellCommitteeRuntimePhase,
  summarizeProducerProofToolResult,
  tb2ProofRoleWorkContainerCandidate,
  tb2WorkContainerArtifactProof,
  tb2WorkContainerExists,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get WON_THIS_TASK() { return WON_THIS_TASK; },
  set WON_THIS_TASK(value) { WON_THIS_TASK = value; },
  get currentSwePatchPathStatus() { return currentSwePatchPathStatus; },
});

// makeDelegateToMember — the own-scope fix: the society collapses every role onto the LEAD (a degenerate all-zero-fit
// formation tie). Rather than fight the formation, EXPLOIT it: make the lead an ORCHESTRATOR. This tool lets the lead
// (after analyzing the task) delegate a step to a SPECIFIC roster role, which runs NOW as its own agent with the
// shared tools (and can propose_solution → reaches the oracle). Distinct roles finally perform their own role.
	const makeDelegateToMember = createDelegateRuntime({
  BRAIN,
  MATRIX_V2,
  MODEL,
  ROLE_DEFS,
  ROSTER_IDS,
  TEAM_ID,
  appendOrgAudit,
  broadcastRoleFinding,
  buildDelegateDiscipline,
  buildDelegateSoftFinalizeAudit,
  buildToolForgePreflight,
  core,
  createMemberContextManager,
  currentTaskAbortSignal,
  currentTaskCellAborted,
  delegateSoftFinalizeArtifactOrder,
  delegateTaskBrief,
  ex,
  hasProducerVerifiedCandidateFor,
  isDelegateSoftFinalizeTimeout,
  makeRoleMeshTools,
  mandateFor,
  meshInboxSummary,
  nestedAgentMaxTurns,
  nestedAgentMs,
  normalizeRoleId,
  ownTeamLogTailForTask,
  planDelegateSoftFinalize,
  producerProofDelegateDisciplinePlan,
  proofDelegateToolset,
  provider,
  recordTaskLifecycleOrgan,
  queueDelegateArtifactCandidate,
  queueTb2RoleWorkContainer,
  renderDelegateDisciplinePrompt,
  renderDelegateSoftFinalizePrompt,
  renderProducerProofDelegateDisciplinePrompt,
  renderToolResultsForFinalizer,
  roleCandidateCountSince,
  rotatingOneWaveEnabled,
  rotationMemberTurnCap,
  runAgentBounded,
  runDelegateArtifactFinalizer,
  runOutputToolNames,
  runOutputUsedTool,
  runtimeRecallForTask,
  shouldForceDelegateArtifactFinalizer,
  summarizeTaskCellRoleEvidence,
  tool,
  toolForgePreflightAuditRow,
  traceSink,
  withOmegaMemberMemory,
  wrapToolsWithArtifactProgressGuard,
  wrapToolsWithProducerProofDelegateDiscipline,
  wrapToolsWithToolForgePreflight,
  wrapToolsWithToolForgeWitness,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_ACTIVE_ROLE_SPEC() { return CURRENT_ACTIVE_ROLE_SPEC; },
  set CURRENT_ACTIVE_ROLE_SPEC(value) { CURRENT_ACTIVE_ROLE_SPEC = value; },
  get CURRENT_CELL_COMMITTEE_PROMPT() { return CURRENT_CELL_COMMITTEE_PROMPT; },
  set CURRENT_CELL_COMMITTEE_PROMPT(value) { CURRENT_CELL_COMMITTEE_PROMPT = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get EXIT_AFTER_TASK_REASON() { return EXIT_AFTER_TASK_REASON; },
  set EXIT_AFTER_TASK_REASON(value) { EXIT_AFTER_TASK_REASON = value; },
  get WORKED_ASSIGNEES() { return WORKED_ASSIGNEES; },
  set WORKED_ASSIGNEES(value) { WORKED_ASSIGNEES = value; },
});

// makeRequestSpecialist — GENERATIVE EMERGENCE as a member tool. A member hits a capability gap → reuse a persisted
// specialist or generate one (role+mandate) → it works the task NOW with the shared tools (can propose_solution) →
// the specialist DEFINITION persists so it's reused forever. Specialists run with sharedTools (NOT request_specialist
// itself → no recursive spawning).
// Adapt the durable SPECIALISTS_FILE into the {load, save} archive contract spawnSpecialist expects
// (organ #8). save() returns a bool and is per-cell elitist (one elite per capability cell) — the
// niche-construction ecological inheritance E_{t+1}=E_t ∪ {member}. merge-on-write so concurrent teams compound.
const specialistStore = {
  load: () => loadSpecialists(),
  save: (sp) => {
    if (!sp || !sp.cell) return false;
    const cur = loadSpecialists();
    if (cur.some((s) => s.cell === sp.cell || (sp.name && s.name === sp.name))) return false; // occupied cell ⇒ no overwrite
    cur.push(sp);
    try { writeFileSync(SPECIALISTS_FILE, JSON.stringify(cur, null, 1)); return true; } catch { return false; }
  },
};
const { makeRequestSpecialist } = createSpecialistRuntime({
  ADAPTERS,
  MODEL,
  ROSTER_IDS,
  TEAM_ID,
  _withTimeout,
  appendOrgAudit,
  arcVisibleTaskPrompt,
  ex,
  extractAnswer,
  extractCode,
  extractPatch,
  gateCandidates,
  provider,
  pushCandidate,
  queueAdapterCandidate,
  runAgentBounded,
  spawnSpecialist,
  specialistAgentMs,
  specialistAuthorMs,
  specialistStore,
  specialistToolMs,
  specialistTurns,
  tool,
  withOmegaMemberMemory,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get WORKED_ASSIGNEES() { return WORKED_ASSIGNEES; },
  set WORKED_ASSIGNEES(value) { WORKED_ASSIGNEES = value; },
});

// runTriangulation — now COMPOSED from the grounded organs (FOUNDATION.md #5 = triangulate over #3
// independent-verify ∧ #4 adversarial-refutation). After a candidate exists, the three distinct-role
// passes run as SEPARATE INPUT-INDEPENDENT agents (re_performer → red_teamer → reviewer) — each authors
// its OWN derivation/checks from the task, never trusting the producer (the correlated-blind-spot fix).
// re_performer may yield an ORTHOGONAL candidate (the load-bearing side effect → CANDIDATES). We DECOUPLE
// the candidate-feeding (run the agent passes FIRST, recording each role's evidence) from the verdict so
// triangulate's fail-closed short-circuit can never drop the orthogonal candidate. The triad verdict is a
// SIGNAL recorded to the mesh/ledger — the EXECUTION oracle (verifyNode) stays the ground truth. A validated
// refutation is routed back to the producer via refutationHandoff. Runs ONCE per task.
const { runTriangulation } = createTriangulationRuntime({
  ADAPTERS,
  ENV,
  M1_TOOLS,
  MODEL,
  OMEGA_ADVERSARIAL_REFUTATION_PROTOCOL,
  OMEGA_INDEPENDENT_VERIFY_PROTOCOL,
  OMEGA_TRIANGULATE_PROTOCOL,
  PY,
  ROLE_DEFS,
  SANDBOX,
  TEAM_ID,
  VERDICT,
  appendOrgAudit,
  arcVisibleTaskPrompt,
  coreBasicTools,
  createPyKernel,
  deferTaskDispose,
  envFlag,
  ex,
  executeToolDef,
  extractAnswer,
  extractCode,
  extractPatch,
  filterHostPythonTools,
  hostPythonExecutionAllowed,
  independentVerify,
  makeRunPython,
  mandateFor,
  mentorGuidanceFor,
  nestedAgentMaxTurns,
  nestedAgentMs,
  planTriangulationRuntime,
  proposeSolution,
  provider,
  pushCandidate,
  queueAdapterCandidate,
  refutationHandoff,
  refute,
  roster,
  runAgentBounded,
  tool,
  toolNameOfDef,
  traceSink,
  triangulate,
  withOmegaMemberMemory,
  wrapToolsWithArtifactProgressGuard,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get LAST_TRIANGULATION() { return LAST_TRIANGULATION; },
  set LAST_TRIANGULATION(value) { LAST_TRIANGULATION = value; },
  get WORKED_ASSIGNEES() { return WORKED_ASSIGNEES; },
  set WORKED_ASSIGNEES(value) { WORKED_ASSIGNEES = value; },
  get currentBestSweCommitteePatch() { return currentBestSweCommitteePatch; },
  get getTok() { return getTok; },
  set getTok(value) { getTok = value; },
  get meshBus() { return meshBus; },
  set meshBus(value) { meshBus = value; },
});

// ── WORKER EXECUTOR — generalise the CONTRACT, not the impl: a runAgent call per node-manager
//    (NOT codeWorkerCommand; we're standalone). One kernel per call, disposed in finally.
//    STAFFING: with roles:ROSTER_ROLES passed to runSocietyTree, the core staffs DISTINCT workers per
//    node — resolveOwner (society-runtime.js) role-matches the subtask role against the roster and falls
//    through to round-robin by position, so society-mode produces distinct assignees (a probe staffed
//    [lead, re_performer, red_teamer, reviewer]). Fan-out lives in the NODE structure + the shared mesh;
//    the framework enables it, we do not hardcode a scaffold to force labels. ──
const PER_SUBTASK_MS = Number(process.env.OMEGA_ORG_PER_SUBTASK_MS || (SMOKE ? 15000 : 240000));
const MAXTURNS = Math.max(1000, Number(process.env.OMEGA_ORG_MAXTURNS || 0));   // NO turn limit: 1000 is a pure safety valve so a looping member eventually returns and the society can assess entropy. A productive member ends by calling propose_solution; the REAL stop is ENTROPY PLATEAU (society) + SUCCESS, never the turn count.
// ── CONTEXT-ROT DETECTOR (de-orphaned, organ-grade reliability signal). The core runtime (runtime.ts:1382)
//    consults a `rotDetector` AFTER each member tool result is appended and BEFORE the next planning turn,
//    turning a SILENT "agent kept going on empty/shape-violating tool output" into a typed signal surfaced on
//    RunOutput.contextRot. Default rot kinds stay advisory ("continue_logged"). One SWE-specific stop is active:
//    when check_patch_applies has already queued a clean patch candidate, halt the member so the execution oracle
//    can grade instead of letting the agent loop on redundant self-checks. FAIL-SAFE: inspect() is wrapped so a
//    detector throw can never crash a member's turn loop (runtime calls inspect with no try/catch). ──
const _rawRotDetector = createContextRotDetector({
  interactive: false,
  dispositions: { empty_result_consumed: "continue_logged", shape_mismatch: "continue_logged", dangling_reference: "continue_logged", plan_divergence: "continue_logged" },
});
const { rotDetector } = createPlateauDetectorRuntime({
  TEAM_ID,
  _rawRotDetector,
  appendOrgAudit,
  artifactProgressRotSignal,
  hasProducerVerifiedCandidateFor,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
});
// ── FAILURE-CASE DISTILLER (P1, de-orphaned). The failedMemory above stores RAW per-task dead-ends keyed by the
//    EXACT (goalKey, inputHash) — _failBlock recalls them ONLY for the same task, so they never generalize ACROSS
//    tasks. distillFailures (core.distillFailures) turns the durable failure record into GENERALIZED, REDACTED seed
//    lessons: we aggregate the EXECUTION-ORACLE `reason` (never the raw approach/code) across ALL tasks, count its
//    recurrence, and feed the cross-task failure-MODE lessons to a simple in-memory sink — then inject the top ones
//    into _insightBlock. The REAL core bridge shapes each seed (benchmarkPrivate:true → review-gated, reversible).
//    Memoized once per process (cheap, advisory). DEFAULT-OFF behind OMEGA_ORG_DISTILL_FAILURES=1 — when off the
//    helper returns [] and _insightBlock is byte-identical to today. The redaction predicate is fail-closed: any
//    lesson that smells like raw code/answer/patch is DROPPED, so task-private content never reaches the prompt. ──
const { distilledCrossTaskFailureLessons } = createFailureDistillationRuntime({
  core,
  failedMemory,
}, {

});
let workerExecutor;

// ── RECORD A FAILURE (the symmetric twin of the verified-WIN saveVerified at the res.ok branch below). ──────────
// The approach text is the failed CANDIDATE (code/answer/patch sliced), NOT res — the ARC fail return carries no
// code. CRITICAL no-circular-verifier rule: `reason` is res.reason (the EXECUTION / oracle output), NEVER an LLM
// opinion. A short stable djb2 of the approach is the dedupe key so a repeated dead-end bumps count (salience), and
// the merge-on-write union (above) folds 13 teams' lists together. Stored under the SAME (goalKey, inputHash) the
// wins use, so the recall in the member prompt is the exact symmetric twin of the win recall.
function _approachOf(cand) {
  if (!cand) return "";
  if (cand.code) return String(cand.code);
  if (cand.patch) return String(cand.patch);
  if (cand.answer != null) return "ANSWER: " + String(cand.answer);
  return "";
}
function recordFailure(task, res, cands) {
  if (!task) return;
  try {
    const list = (cands && cands.length ? cands : []).map(_approachOf).filter(Boolean);
    // if no candidate was ever produced, record the structural dead-end itself (still execution-derived: res.reason).
    const approaches = list.length ? list : ["(no gradable candidate was produced)"];
    const output = [];
    const seen = new Set();
    for (const a of approaches) {
      const approachHash = stableKeyHash(a).slice(0, 12);
      if (seen.has(approachHash)) continue; seen.add(approachHash);
      output.push({ approachHash, approach: a.slice(0, 1200), reason: String(res && res.reason || "rejected").slice(0, 400), count: 1 });
    }
    failedMemory.saveVerified({
      goalKey: goalKeyOf(task.benchmark + ":" + task.id),
      inputHash: taskInputHash(task),
      output,
      certificateKind: "execution",
      evidence: String(res && res.reason || "rejected").slice(0, 400), // EXECUTION/oracle output — never an LLM opinion
      verifiedBy: "execution-oracle",
      lineage: { generation: CURRENT_GENERATION, branchRef: CURRENT_BRANCH_REF },
    });
  } catch {}
}

// ── VERIFY NODE = THE ORACLE ROUTER (execution-grounded, fail-closed) ──────────
// Route the current task to its oracle and EXECUTE. On FAIL, teach the raw reason to every
// member's mesh inbox (no prescribed fix → general) so grow-on-struggle re-delegates smarter.
let LAST_VERIFY = null;
let LAST_TRIANGULATION = null;   // the grounded triangulate(...) conjunctive-corroboration SIGNAL (not ground truth)
let EARLY_LEDGERED_THIS_TASK = false;
let ORACLE_VERDICT_LEDGERED_THIS_TASK = false;
let LAST_ORACLE_VERDICT_ROW = null;
let TASK_ABORT_LEDGER_IN_PROGRESS = false;
const { appendEarlyPassLedger, appendImmediateOracleVerdictLedger, appendMemberWallExitLedger, compactWinArtifactForMemory, latestPostOracleRepairPrompt, persistPostOracleRepairFeedback } = createPostOracleRuntime({
  ORACLES,
  POST_ORACLE_REPAIR_FILE,
  SOL_DIR,
  TEAM_ID,
  appendBenchmarkLedger,
  appendFileSync,
  appendOrgAudit,
  appendTeamRoomNote,
  buildPostOracleRepairPlan,
  hasGradableCandidateFor,
  lastArcRunPySolve,
  loadJSONL,
  normalizeRoleId,
  persistSocietyImprovementOrganFindings,
  postOracleRepairAuditRow,
  queueAdapterCandidate,
  renderPostOracleRepairPrompt,
  roundHasMemorySeededCandidate,
  updateSharedConsciousness,
  writeFileSync,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_CELL_COMMITTEE() { return CURRENT_CELL_COMMITTEE; },
  set CURRENT_CELL_COMMITTEE(value) { CURRENT_CELL_COMMITTEE = value; },
  get CURRENT_GENERATION() { return CURRENT_GENERATION; },
  set CURRENT_GENERATION(value) { CURRENT_GENERATION = value; },
  get EARLY_LEDGERED_THIS_TASK() { return EARLY_LEDGERED_THIS_TASK; },
  set EARLY_LEDGERED_THIS_TASK(value) { EARLY_LEDGERED_THIS_TASK = value; },
  get FORGED_THIS_ROUND() { return FORGED_THIS_ROUND; },
  set FORGED_THIS_ROUND(value) { FORGED_THIS_ROUND = value; },
  get LAST_ORACLE_VERDICT_ROW() { return LAST_ORACLE_VERDICT_ROW; },
  set LAST_ORACLE_VERDICT_ROW(value) { LAST_ORACLE_VERDICT_ROW = value; },
  get LAST_TRIANGULATION() { return LAST_TRIANGULATION; },
  set LAST_TRIANGULATION(value) { LAST_TRIANGULATION = value; },
  get LAST_VERIFY() { return LAST_VERIFY; },
  set LAST_VERIFY(value) { LAST_VERIFY = value; },
  get ORACLE_VERDICT_LEDGERED_THIS_TASK() { return ORACLE_VERDICT_LEDGERED_THIS_TASK; },
  set ORACLE_VERDICT_LEDGERED_THIS_TASK(value) { ORACLE_VERDICT_LEDGERED_THIS_TASK = value; },
  get TASK_ABORT_LEDGER_IN_PROGRESS() { return TASK_ABORT_LEDGER_IN_PROGRESS; },
  set TASK_ABORT_LEDGER_IN_PROGRESS(value) { TASK_ABORT_LEDGER_IN_PROGRESS = value; },
  get WORKED_ASSIGNEES() { return WORKED_ASSIGNEES; },
  set WORKED_ASSIGNEES(value) { WORKED_ASSIGNEES = value; },
  get meshBus() { return meshBus; },
  set meshBus(value) { meshBus = value; },
  get verifyNode() { return verifyNode; },
  set verifyNode(value) { verifyNode = value; },
});
const { commitForGrading, currentBestSweCommitteePatch, currentSwePatchApplyStatus, currentSwePatchPathStatus, currentSwePatchQualityStatus } = createSweCandidateRuntime({
  ADAPTERS,
  candidatePatchNonvacuity,
  candidates,
  classifySwePatchTouchedPaths,
  memberReliability,
  rankCandidatesForSubmission,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
});
let verifyNode;

// ── DECOMPOSITION DIRECTIVE — a CONDITIONAL nudge (NOT a force). The core's decomposition validator
//    (decomposeTbTask/isValidRole in tb-task-decomposition.js) ACCEPTS ONLY the roles
//    explore|implement|test|fix|package|review and SILENTLY DROPS any subtask with a role outside that
//    set → the whole decomposition fails → mode:single → collapse-to-lead. The previous directive labeled
//    subtasks with ROSTER names (analyst/engineer/re_performer/red_teamer/reviewer), which the validator
//    rejected, so society-mode never engaged. We now label with the CORE-VALID role names so that WHEN
//    Gemini decomposes, the subtasks PASS validation and society-mode engages with distinct staffing.
//    NOTE on staffing: subtask.role is a VALIDATION + ORDERING token only — the worker's actual behavior
//    comes from its ROSTER mandate (mandateById.get(assignee)). resolveOwner (society-runtime.js) tries a
//    role-match against the roster role names and, since explore/implement/review do NOT prefix-match a
//    roster name, falls through to ROUND-ROBIN by position → distinct workers per node (the probe staffed
//    [lead, re_performer, red_teamer, reviewer]). So distinct staffing holds via round-robin, not 1:1 labels.
//    CONDITIONAL framing mirrors the core system prompt's own "bias strongly toward single-agent": an atomic
//    single-fact task is told to STAY mode:single, so it is NOT force-fanned-out into a phantom society.
const DECOMP_DIRECTIVE = "\n\nIf — and ONLY if — this task is genuinely MULTI-STEP (multiple independent deliverables, or a real build→verify pipeline), decompose into an ordered society of subtasks and set each subtask's `role` to one of EXACTLY these valid role names (any other role name is dropped by the validator): explore | implement | test | fix | package | review. A sensible sequence:\n" +
  "  subtask-1 role=explore: ANALYZE the task and state a precise HYPOTHESIS/plan (the transformation rule for ARC · the key facts+approach for GAIA/finance · the bug + fix-site for SWE).\n" +
  "  subtask-2 role=implement: PRODUCE the solution from the analysis and call propose_solution (`def solve(grid)` for ARC · the final answer for GAIA/finance · a unified-diff patch for SWE). depends on subtask-1.\n" +
  "  subtask-3 role=fix: independently RE-DERIVE by a DIFFERENT method to cross-check (and, for code/repo tasks, repair any defect the cross-check exposes), then propose_solution. depends on subtask-1.\n" +
  "  subtask-4 role=test: try to BREAK/refute the candidates — find a counterexample, a missing requirement, or a flaw; report it on the mesh. depends on subtask-2, subtask-3.\n" +
  "  subtask-5 role=review: VERIFY the best candidate against ALL requirements, then call propose_solution with the verified winner. depends on subtask-2, subtask-3, subtask-4.\n" +
  "Each subtask is owned by a DISTINCT member performing its OWN role; they coordinate on the shared mesh. " +
  "BUT if this is a SINGLE atomic objective (one fact, one short answer, no pipeline), DO NOT fan out — keep it mode:single so one member solves it directly.";

// ── DECOMPOSE-TREE ORGAN (#9) gate — replace the COLLAPSING free DECOMP_DIRECTIVE with an EXPLICIT
//    decompose-into-verifiable-nodes plan (one Gemini call per task at attempt 0). Default ON; OMEGA_ORG_DECOMPOSE=0 disables.
const ORG_DECOMPOSE = process.env.OMEGA_ORG_DECOMPOSE !== "0";
// Cache the decomposition so it is computed ONCE per task (one extra model call per task, NOT per member).
const { briefText, decompositionDirectiveFor, node } = createDecompositionRuntime({
  ADAPTERS,
  DECOMP_DIRECTIVE,
  MATRIX_LINEAGE_ROSTER,
  MODEL,
  NUM_TEAMS,
  ORG_DECOMPOSE,
  TEAM_ID,
  appendOrgAudit,
  arcVisibleTaskPrompt,
  decompMemory,
  decomposeTree,
  elasticDecompositionForTask,
  goalKeyOf,
  provider,
  withTimeout,
}, {

});

// ============================================================================
// LOAD ONE ARC TASK + RUN THE ORG THROUGH runSocietyTree
// ============================================================================
// ── INNER society-codegen: run the EXISTING 6-member holonic society (+ mesh + grow-on-struggle +
//    emergence) for ONE node goal. This is the spine, UNCHANGED — it just moves INSIDE runRsiGoal.solve.
//    Returns the society tree result + the trace for fan-out accounting.
async function runSocietyForNode(goalText) {
  const _bench = CURRENT_TASK && CURRENT_TASK.benchmark;
  const _rotationGuards = rotationRuntimeGuards({ matrixV2: MATRIX_V2, benchmark: _bench, env: process.env });
  const _rotationOneWave = _rotationGuards.rotationOneWave;
  const _rotationTiming = _rotationOneWave ? rotationTimingDefaults({ benchmark: _bench, env: process.env }) : null;
  recordTaskLifecycleOrgan("task-rotation-policy", {
    point: "post-solve",
    outcome: _rotationOneWave ? "advised" : "evaluated",
    evidence: "society runtime guards evaluated: rotationOneWave=" + _rotationOneWave + " disableInCellReproduction=" + !!_rotationGuards.disableInCellReproduction + (_rotationTiming ? " memberWallMs=" + _rotationTiming.memberWallMs + " societyMaxRounds=" + _rotationTiming.societyMaxRounds : ""),
  });
  const _matrixMission = isMatrixMissionBenchmark(_bench);
  const _matrixLimits = _matrixMission ? matrixMissionSocietyLimits({ env: process.env, smoke: SMOKE }) : null;
  const _shortBenchOneWave = _rotationOneWave || (MATRIX_V2 && CURRENT_TASK && ["gaia", "finance"].includes(String(CURRENT_TASK.benchmark || "").toLowerCase()) && process.env.OMEGA_ORG_SHORT_BENCH_ONE_WAVE !== "0");
  const successCriteria =
    _bench === "arc"
      ? ["a def solve(grid) that an execution oracle confirms reproduces all train outputs and matches gold on held-out test"]
      : (_bench === "matrix" || _bench === "free")
        ? ["an auditable deliverable, question, source proposal, tool, memory update, or next-goal decomposition that moves the Matrix mission forward"]
        : ["a benchmark-shaped candidate that the strongest available oracle or audit path can verify"];
  const rootCharter = {
    goal: goalText,
    successCriteria,
    budget: { steps: Math.max(1000, Number(process.env.OMEGA_ORG_STEPS || 0)), depthRemaining: _shortBenchOneWave ? 0 : Number(process.env.OMEGA_ORG_DEPTH || 2) },
    authorityScope: ["analyze", "implement", "verify", "delegate", "integrate"],
  };
  const treeTrace = [];
  // NO ARBITRARY TASK WALL. The REAL stops are SUCCESS (oracle pass → done early) + ENTROPY PLATEAU (runRsiGoal
  // depthPolicy — society stops improving → terminate). budgetMs is ONLY a safety ceiling so a pathological
  // non-converging task can't hang a team forever. Heavy benchmarks (swe/tb2 — explore real repos/terminals) get 6h
  // by default; short-answer ones obey the fleet budgetMs/light-budget setting. (SMOKE stays tiny.)
  const _heavyTask = !SMOKE && CURRENT_TASK && isHeavyRuntimeBenchmark(CURRENT_TASK.benchmark);
  const _lightBudgetMs = Number(process.env.OMEGA_ORG_LIGHT_BUDGET_MS || process.env.OMEGA_ORG_BUDGET_MS || 300000);
  const _baseBudgetMs = SMOKE ? 60000 : (_heavyTask ? heavyRuntimeBudgetMs() : _lightBudgetMs);
  const _rotationTaskWallMs = _rotationOneWave ? rotationTaskCellWallMs({ matrixV2: MATRIX_V2, benchmark: _bench, env: process.env }) : 0;
  const budgetMs = _rotationTaskWallMs ? (_heavyTask ? Math.max(_baseBudgetMs, _rotationTaskWallMs) : Math.min(_baseBudgetMs, _rotationTaskWallMs)) : _baseBudgetMs;
  const societyMaxRounds = _matrixMission
    ? _matrixLimits.maxRounds
    : (_rotationTiming
    ? _rotationTiming.societyMaxRounds
    : (_shortBenchOneWave
    ? Math.max(1, Number(process.env.OMEGA_ORG_SHORT_BENCH_MAXROUNDS || 4))
	    : (SMOKE ? 2 : Math.max(1000, Number(process.env.OMEGA_ORG_MAXROUNDS || 0)))));
  const societyMaxMessages = _matrixMission
    ? _matrixLimits.maxMessages
    : (_rotationTiming
    ? _rotationTiming.societyMaxMessages
    : (_shortBenchOneWave
    ? Math.max(16, Number(process.env.OMEGA_ORG_SHORT_BENCH_MAXMSG || 32))
    : Math.max(100000, Number(process.env.OMEGA_ORG_MAXMSG || 0))));
  // Capped at 1 on purpose: runSociety used to cap maxPeerRounds at 1 and now runs every round asked for, so
  // the matrix limit and OMEGA_ORG_PEER_ROUNDS (the "broad" population variant sets 2) keep their old effect.
  const societyPeerRounds = _matrixMission
    ? Math.min(1, _matrixLimits.maxPeerRounds)
    : (_shortBenchOneWave
    ? 0
    : Math.min(1, Math.max(0, Math.ceil(Number(process.env.OMEGA_ORG_PEER_ROUNDS ?? (_heavyTask ? 0 : 1))) || 0)));
  if (_rotationOneWave) {
    const _rotationTurnCap = rotationMemberTurnCap({ matrixV2: MATRIX_V2, benchmark: _bench, env: process.env, baseMaxTurns: MAXTURNS || 1000 });
    console.log("[omega-org] MATRIX-V2 ROTATING-WAVE " + String(CURRENT_TASK.benchmark) + " " + String(CURRENT_TASK.id) + " — societyMaxRounds=" + societyMaxRounds + " maxPeerRounds=0 memberWallMs=" + _rotationTiming.memberWallMs + " taskCellWallMs=" + budgetMs + " memberTurnCap=" + _rotationTurnCap + " inCellReproduction=" + (_rotationGuards.disableInCellReproduction ? "off" : "on") + ".");
  } else if (_shortBenchOneWave) {
    console.log("[omega-org] MATRIX-V2 ONE-WAVE " + String(CURRENT_TASK.benchmark) + " " + String(CURRENT_TASK.id) + " — societyMaxRounds=" + societyMaxRounds + " maxPeerRounds=0.");
  } else if (_matrixMission) {
    console.log("[omega-org] MATRIX-V2 MISSION-COMPACT " + String(CURRENT_TASK.id) + " — societyMaxRounds=" + societyMaxRounds + " maxPeerRounds=" + societyPeerRounds + ".");
  }
  const survivalPressureOptions = (_rotationGuards.disableInCellReproduction || process.env.OMEGA_ORG_SURVIVAL === "0") ? {} : {
    societyLearning: {
      enabled: true,
      survivalPressure: {
        enabled: true,
        carryingCapacity: Math.max(1, Number(process.env.OMEGA_ORG_CARRYING_CAPACITY) || 8),
        selection: { atRiskBelow: 0.4, cullAtRisk: true },
      },
    },
  };
  const activeRoleSpec = CURRENT_ACTIVE_ROLE_SPEC && Array.isArray(CURRENT_ACTIVE_ROLE_SPEC.candidates) && CURRENT_ACTIVE_ROLE_SPEC.candidates.length ? CURRENT_ACTIVE_ROLE_SPEC : null;
  const societyCandidates = activeRoleSpec ? CURRENT_ACTIVE_ROLE_SPEC.candidates : candidates;
  const societyRoles = activeRoleSpec && Array.isArray(CURRENT_ACTIVE_ROLE_SPEC.roles) && CURRENT_ACTIVE_ROLE_SPEC.roles.length ? CURRENT_ACTIVE_ROLE_SPEC.roles : ROSTER_ROLES;
  const societyRoster = activeRoleSpec && Array.isArray(CURRENT_ACTIVE_ROLE_SPEC.roster) && CURRENT_ACTIVE_ROLE_SPEC.roster.length ? CURRENT_ACTIVE_ROLE_SPEC.roster : roster;
  const spanHardMax = Math.max(6, Number(process.env.OMEGA_ORG_SPAN_HARD_MAX || 16) || 16);
  const desiredSpan = Math.max(6, Number(process.env.OMEGA_ORG_SPAN_OF_CONTROL || 0) || 0, Number(CURRENT_CELL_COMMITTEE && CURRENT_CELL_COMMITTEE.maxMembers || 0) || 0, societyRoster.length || 0);
  const societySpanOfControl = Math.max(6, Math.min(desiredSpan, spanHardMax));
  const result = await runSocietyTree(
    rootCharter,
    societyCandidates,
    { quorum: 1, tenantId: "omega-org", societyId: "omega-org" },
    {
      spanOfControl: societySpanOfControl, // task-cell committee size, bounded by env for runtime safety
      traceSink: treeTrace,
      verifyNode,                        // execution oracle still gates grow-on-struggle inside the society
      runtimeOptions: {
        workerProvider: provider,
        decompositionProvider: provider, // REAL Gemini decomposes — no hardcoded scaffold
        // LLM-emergence (model-scored team formation) was 41% of all calls — re-scoring a FIXED 6-role roster every
        // task. Gate it OFF by default (deterministic role assignment; grow-on-struggle stays = the real self-org).
        // Re-enable per-team with OMEGA_ORG_EMERGENCE=1 where task-adaptive formation is worth the cost.
        ...(process.env.OMEGA_ORG_EMERGENCE === "1" ? { emergenceProvider: provider } : {}),
        workerExecutor,
        meshBus,                          // our bus — held by reference (mesh.enabled NOT set)
        meshRoster: societyRoster,
        roles: societyRoles,              // FRAMEWORK staffs distinct roles (no more all-collapse-to-lead)
        // termination kept ONLY as safety walls (NOT the convergence signal — that is entropyShouldDecompose
        // via runRsiGoal.depthPolicy at the tree level). depthRemaining:2 (above) is the real grow-on-struggle knob.
        // NO round/message limit: huge safety values so the SOCIETY keeps iterating as long as ENTROPY is still
        // decreasing (depthPolicy decides). The society stops when entropy PLATEAUS or it SUCCEEDS — never at a fixed
        // round/message count. perSubtaskMs = budgetMs (no separate subtask time-gate; the per-member wall is the valve).
        termination: { maxRounds: societyMaxRounds, maxMessages: societyMaxMessages, maxWallClockMs: budgetMs, maxStallRounds: _shortBenchOneWave ? 1 : undefined, perSubtaskMs: budgetMs },
        maxPeerRounds: societyPeerRounds,
        // SURVIVAL PRESSURE (Darwinian cull+reproduce BETWEEN waves — never mid-task). The core runs this in
        // evolveSocietyAfterWave→applySurvivalSelectionAfterWave (society-runtime.ts L2080/2562), gated on
        // societyLearning.enabled AND survivalPressure.enabled — both default-OFF. We enable it with a CONCRETE
        // carryingCapacity (NO bare flag → no NaN; the prior attempt deferred exactly because a flag alone left it
        // NaN). carryingCapacity:8 = the 6 base roster members + headroom for grow-on-struggle offspring, so the
        // base team is never culled by mere overflow — only a member whose measured fitness falls below
        // selection.atRiskBelow (0.4) is culled (selection.cullAtRisk), then capacity refills from the fittest
        // survivors. outcomeEvaluator is OPTIONAL (defaults to subtask-reached-done = the real per-wave signal), so
        // we rely on that default rather than fabricating a custom scorer. Disable with OMEGA_ORG_SURVIVAL=0.
        ...survivalPressureOptions,
      },
    }
  );
  return { result, treeTrace };
}

// ── ENTROPY signal: real progress measure from the round's DISTINCT candidate train-outcomes.
//    High member disagreement → high entropy → keep decomposing; convergence → entropy→0 → STOP.
// benchmark-agnostic input hash (ARC uses train pairs; others use the question/id) — for memory recall + lineage stamp.
const taskInputHash = (t) => { try { return inputHashOf(t && t.benchmark === "arc" ? t.train : [{ q: String((t && (t.question || t.id || t._file)) || "x") }]); } catch { return "h"; } };
verifyNode = createVerifyNode({
  ADAPTERS,
  BRAIN,
  BRAIN_CONSOLIDATE,
  BRAIN_SQLITE,
  ORACLES,
  SMOKE,
  TEAM_ID,
  WIN_PERSIST_CAP,
  _kw,
  appendCandidateAuditSnapshot,
  appendCandidateOracleReadinessAudit,
  appendEarlyPassLedger,
  appendFileSync,
  appendImmediateOracleVerdictLedger,
  appendOrgAudit,
  brainMemory,
  candidateReadinessBlockedVerdict,
  commitForGrading,
  compactWinArtifactForMemory,
  core,
  emitVerifierFabricTraveler,
  gateCandidates,
  generalizeText,
  goalKeyOf,
  memberReliability,
  memoryRemember,
  persistPostOracleRepairFeedback,
  recordFailure,
  recordFitness,
  recordMemberOutcome,
  recordToolOutcome,
  recordTaskLifecycleOrgan,
  requestPostLedgerExitAfterOracle,
  roster,
  runOracleBoundary,
  shouldReuseTerminalOracleVerdict,
  taskInputHash,
  verifiedMemory,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_BRANCH_REF() { return CURRENT_BRANCH_REF; },
  set CURRENT_BRANCH_REF(value) { CURRENT_BRANCH_REF = value; },
  get CURRENT_GENERATION() { return CURRENT_GENERATION; },
  set CURRENT_GENERATION(value) { CURRENT_GENERATION = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get EARLY_LEDGERED_THIS_TASK() { return EARLY_LEDGERED_THIS_TASK; },
  set EARLY_LEDGERED_THIS_TASK(value) { EARLY_LEDGERED_THIS_TASK = value; },
  get EXIT_AFTER_TASK_REASON() { return EXIT_AFTER_TASK_REASON; },
  set EXIT_AFTER_TASK_REASON(value) { EXIT_AFTER_TASK_REASON = value; },
  get IN_EARLY_CERTIFY() { return IN_EARLY_CERTIFY; },
  set IN_EARLY_CERTIFY(value) { IN_EARLY_CERTIFY = value; },
  get LAST_VERIFY() { return LAST_VERIFY; },
  set LAST_VERIFY(value) { LAST_VERIFY = value; },
  get ORACLE_VERDICT_LEDGERED_THIS_TASK() { return ORACLE_VERDICT_LEDGERED_THIS_TASK; },
  set ORACLE_VERDICT_LEDGERED_THIS_TASK(value) { ORACLE_VERDICT_LEDGERED_THIS_TASK = value; },
  get USED_FORGED_THIS_TASK() { return USED_FORGED_THIS_TASK; },
  set USED_FORGED_THIS_TASK(value) { USED_FORGED_THIS_TASK = value; },
  get WON_THIS_TASK() { return WON_THIS_TASK; },
  set WON_THIS_TASK(value) { WON_THIS_TASK = value; },
  get WORKED_ASSIGNEES() { return WORKED_ASSIGNEES; },
  set WORKED_ASSIGNEES(value) { WORKED_ASSIGNEES = value; },
  get meshBus() { return meshBus; },
  set meshBus(value) { meshBus = value; },
});
workerExecutor = createWorkerExecutor({
  ADAPTERS,
  ARC_RUNPY_SEEN,
  BRAIN,
  ENV,
  FORGE_SANDBOX_ON,
  HEAVY_RUNTIME_MIN_MS,
  LIVE_REPO,
  M1_TOOLS,
  MATRIX_V2,
  MAXTURNS,
  MISSION,
  MODEL,
  ORACLES,
  ORG_LEDGER,
  PER_SUBTASK_MS,
  PY,
  ROLE_DEFS,
  SANDBOX,
  SMOKE,
  SOL_DIR,
  SOURCE_LINEAGE_LEDGER,
  SOURCE_PATCH_TOOL_ENABLED,
  SOURCE_PROMOTION_LEDGER,
  TEAM_ID,
  TOOL_CONTEXT_SUITABILITY_PROTOCOL,
  _dedupeTools,
  _genomeAllowSet,
  _genomeDenySet,
  _hasNativeToolHealth,
  _isContextUnsuitableTool,
  _isGenomeExcludedTool,
  _isHealthQuarantinedTool,
  _markNativeToolHealth,
  _tb2CurrentWorkContainer,
  _toolId,
  appendMemberWallExitLedger,
  appendOrgAudit,
  appendToolForgeWitness,
  arcRunpyKey,
  arcVisibleTaskPrompt,
  askMatrixTool,
  auditToolResultSummary,
  awaitCandidatePostprocessBeforeOracle,
  brainMemory,
  briefText,
  buildDelegateDiscipline,
  clearCellCommitteeRuntime,
  composeAbortSignal,
  core,
  createImproveTool,
  createMemberContextManager,
  createPyKernel,
  curiosityHintFor,
  currentBestSweCommitteePatch,
  currentExecutingMatrixGoal,
  currentSwePatchPathStatus,
  currentTaskAbortSignal,
  currentTaskCellAborted,
  deferTaskDispose,
  delegateFinalizerSpec,
  delegateTaskBrief,
  demoteSweCandidateAfterProducerProofFailure,
  distilledCrossTaskFailureLessons,
  drainTaskDisposers,
  emitSocietyGenomeRuntimeAudit,
  envFlag,
  ex,
  executeToolDef,
  exitOnFinalizerTimeoutEnabled,
  exitOnMemberWallEnabled,
  failedMemory,
  filterHostPythonTools,
  forgeStore,
  getTok,
  goalKeyOf,
  governance,
  hasGradableCandidateFor,
  hasProducerVerifiedCandidateFor,
  heavyRuntimeMs,
  heavyRuntimeWallMs,
  hostPythonExecutionAllowed,
  isEmptyResult,
  isHeavyRuntimeBenchmark,
  isInfraProviderError,
  isMemberWallCaptureText,
  knowledge,
  lastArcRunPySolve,
  latestPostOracleRepairPrompt,
  loadEditPatterns,
  loadJSONL,
  makeDelegateToMember,
  makeForgeTool,
  makeRequestSpecialist,
  makeRunPython,
  makeToolSearchTools,
  mandateFor,
  matrixCloseFeedbackTool,
  matrixSourceActuationReadyForGoalIds,
  matrixVerdictTool,
  maybeEarlyCertifyQueuedCandidate,
  maybeRunLineageMemberBridge,
  maybeTriangulateQueuedCandidate,
  memoryRender,
  normalizeRoleId,
  observeCuriosityTurn,
  ownTeamLogTailForTask,
  persistSocietyImprovementOrganFindings,
  planSourceRepair,
  promoteSweProducerProofEvidence,
  proposeSolution,
  proposeSourcePatchTool,
  provider,
  pushCandidate,
  queueAdapterCandidate,
  queueTb2RoleWorkContainer,
  readTeamRoomBlock,
  recallInsights,
  recordTaskLifecycleOrgan,
  recordToolOutcome,
  renderEditPatternHints,
  renderSourceEditContractContext,
  renderSourceRepairPrompt,
  renderToolResultsForFinalizer,
  repairSemanticWeakTb2ProducerProof,
  requestPostLedgerExitAfterOracle,
  roomPathForBenchmark,
  rotDetector,
  rotatingOneWaveEnabled,
  rotationFinalizerTimeoutAction,
  rotationMemberTurnCap,
  rotationMemberWallExitAfterLedger,
  rotationMemberWallImmediateExit,
  rotationMemberWallNoCandidateAction,
  rotationTimingDefaults,
  runAgentBounded,
  runArtifactFinalizer,
  runCandidateArtifactRepairBeforeOracle,
  runDelegateArtifactFinalizer,
  runProducerProofAutoSmokeForCurrentCandidates,
  runtimeRecallForTask,
  scheduleCommitteeProducerProofIfNeeded,
  selectRelevantToolPlan,
  sendTaskCellMeshMessages,
  setCellCommitteeRuntimePhase,
  sharedConsciousnessBlock,
  shouldForceFinalizeSubtask,
  sleep,
  stableKeyHash,
  taskInputHash,
  tb2CandidateSemanticWeak,
  tb2ProducerProofSemanticWeak,
  tb2WorkContainerArtifactProof,
  tb2WorkContainerExists,
  tool,
  toolHealth,
  toolNameOfDef,
  toolResultsHaveAnswerSignal,
  traceSink,
  verifyNode,
  withOmegaMemberMemory,
  wrapToolsWithArtifactProgressGuard,
  wrapToolsWithToolForgePreflight,
  wrapToolsWithToolForgeWitness,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CELL_COMMITTEE_STAFFED_TASK() { return CELL_COMMITTEE_STAFFED_TASK; },
  set CELL_COMMITTEE_STAFFED_TASK(value) { CELL_COMMITTEE_STAFFED_TASK = value; },
  get CURRENT_CELL_COMMITTEE() { return CURRENT_CELL_COMMITTEE; },
  set CURRENT_CELL_COMMITTEE(value) { CURRENT_CELL_COMMITTEE = value; },
  get CURRENT_CELL_COMMITTEE_PROMPT() { return CURRENT_CELL_COMMITTEE_PROMPT; },
  set CURRENT_CELL_COMMITTEE_PROMPT(value) { CURRENT_CELL_COMMITTEE_PROMPT = value; },
  get CURRENT_CELL_SCHEDULE() { return CURRENT_CELL_SCHEDULE; },
  set CURRENT_CELL_SCHEDULE(value) { CURRENT_CELL_SCHEDULE = value; },
  get CURRENT_DELEGATE_SHARED_TOOLS() { return CURRENT_DELEGATE_SHARED_TOOLS; },
  set CURRENT_DELEGATE_SHARED_TOOLS(value) { CURRENT_DELEGATE_SHARED_TOOLS = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get CURRENT_TASK_BATCH_PROMPT() { return CURRENT_TASK_BATCH_PROMPT; },
  set CURRENT_TASK_BATCH_PROMPT(value) { CURRENT_TASK_BATCH_PROMPT = value; },
  get CURRENT_TASK_BATCH_STATS() { return CURRENT_TASK_BATCH_STATS; },
  set CURRENT_TASK_BATCH_STATS(value) { CURRENT_TASK_BATCH_STATS = value; },
  get EXIT_AFTER_TASK_REASON() { return EXIT_AFTER_TASK_REASON; },
  set EXIT_AFTER_TASK_REASON(value) { EXIT_AFTER_TASK_REASON = value; },
  get INFRA_SKIP_THIS_TASK() { return INFRA_SKIP_THIS_TASK; },
  set INFRA_SKIP_THIS_TASK(value) { INFRA_SKIP_THIS_TASK = value; },
  get LAST_EARLY_GRADED_COUNT() { return LAST_EARLY_GRADED_COUNT; },
  set LAST_EARLY_GRADED_COUNT(value) { LAST_EARLY_GRADED_COUNT = value; },
  get LAST_VERIFY() { return LAST_VERIFY; },
  set LAST_VERIFY(value) { LAST_VERIFY = value; },
  get REJECTED_CANDIDATE_ARTIFACTS() { return REJECTED_CANDIDATE_ARTIFACTS; },
  set REJECTED_CANDIDATE_ARTIFACTS(value) { REJECTED_CANDIDATE_ARTIFACTS = value; },
  get USED_FORGED_THIS_TASK() { return USED_FORGED_THIS_TASK; },
  set USED_FORGED_THIS_TASK(value) { USED_FORGED_THIS_TASK = value; },
  get WON_THIS_TASK() { return WON_THIS_TASK; },
  set WON_THIS_TASK(value) { WON_THIS_TASK = value; },
  get WORKED_ASSIGNEES() { return WORKED_ASSIGNEES; },
  set WORKED_ASSIGNEES(value) { WORKED_ASSIGNEES = value; },
  get _forgeSandbox() { return _forgeSandbox; },
  set _forgeSandbox(value) { _forgeSandbox = value; },
  get _forgeSandboxRoot() { return _forgeSandboxRoot; },
  set _forgeSandboxRoot(value) { _forgeSandboxRoot = value; },
  get forge() { return forge; },
  set forge(value) { forge = value; },
  get meshBus() { return meshBus; },
  set meshBus(value) { meshBus = value; },
});
async function candidateOutcomeEntropy() {
  const task = CURRENT_TASK;
  if (!task || task.benchmark !== "arc" || CANDIDATES.length === 0) return 1; // no signal yet → stay uncertain
  const outcomes = [];
  for (const c of CANDIDATES) {
    const out = await runProg(c.code, task.train.map((p) => p.input));
    outcomes.push(out ? JSON.stringify(out) : "ERR"); // distinct train-output vectors (or error bucket)
  }
  return entropyFromOutcomes(outcomes);
}
function verifiedRecallCandidate(rec, recallBy) {
  const seed = { by: "verified-memory:" + String(recallBy || "recall"), note: "fresh-coverage-memory-seed", memorySeeded: true, fromVerifiedMemory: true };
  if (rec && rec.code) return { ...seed, code: rec.code };
  if (rec && rec.patch) return { ...seed, patch: rec.patch };
  if (rec && rec.workContainer) return { ...seed, workContainer: rec.workContainer };
  if (rec && rec.tb2WorkContainer) return { ...seed, tb2WorkContainer: rec.tb2WorkContainer };
  if (rec && rec.answer != null && String(rec.answer).trim()) return { ...seed, answer: String(rec.answer) };
  const kind = String((rec && rec.artifactKind) || (rec && rec.result && rec.result.artifactKind) || "").toLowerCase();
  if (rec && rec.output != null && String(rec.output).trim()) {
    if (kind === "code") return { ...seed, code: String(rec.output) };
    if (kind === "patch") return { ...seed, patch: String(rec.output) };
    if (kind === "answer") return { ...seed, answer: String(rec.output) };
    if (kind === "workcontainer" || kind === "tb2workcontainer") return { ...seed, workContainer: String(rec.output) };
  }
  return null;
}
function submitVerifiedRecallSeed(task, seed) {
  if (!task || !seed) return false;
  const hasArtifact =
    (task.benchmark === "arc" && seed.code) ||
    (task.benchmark === "swe" && seed.patch) ||
    ((task.benchmark === "gaia" || task.benchmark === "finance" || task.benchmark === "tb2") && (seed.answer != null || seed.patch || seed.workContainer || seed.tb2WorkContainer));
  if (!hasArtifact) return false;
  const before = CANDIDATES.length;
  const r = queueAdapterCandidate(seed);
  return !!(r && r.accepted && !r.duplicate && CANDIDATES.length > before);
}

const runOrgOnTask = createTaskRuntime({
  ADAPTERS,
  ARC_RUNPY_SEEN,
  CANDIDATE_CHECKPOINT_FILE,
  CANDIDATE_CHECKPOINT_RESUME_TARGET,
  FLEET_FRESH_COVERAGE,
  MATRIX_V2,
  MISSION,
  NUM_TEAMS,
  ORACLES,
  ROLE_DEFS,
  ROSTER_IDS,
  TEAM_ID,
  TOOL_COMPOUNDING_PROTOCOL,
  _withTimeout,
  afterCandidateQueued,
  appendCandidateAuditSnapshot,
  appendCandidateOracleReadinessAudit,
  appendOrgAudit,
  arcVisibleTaskPrompt,
  awaitCandidatePostprocessBeforeOracle,
  buildForge,
  candidateOutcomeEntropy,
  checkpointResumeOracleFirstDecision,
  commitForGrading,
  createSocietyMeshBus,
  decompositionDirectiveFor,
  drainTaskDisposers,
  emitTaskFreshnessAudit,
  emitVerifierFabricTraveler,
  ensureTaskLifecycleOrgans,
  existsSync,
  forgeStore,
  gateCandidates,
  goalKeyOf,
  loadSpecialists,
  node,
  planSocietyCellCommittee,
  planTaskCellSchedule,
  queueAdapterCandidate,
  readFileSync,
  recordFailure,
  recordFitness,
  recordTaskLifecycleOrgan,
  renderSocietyCellCommitteePrompt,
  renderTaskCellSchedulePrompt,
  requestPostLedgerExitAfterOracle,
  restoredCandidateProducerProofState,
  roster,
  rotatingOneWaveEnabled,
  roundHasMemorySeededCandidate,
  runArcDeterministicPreflight,
  runArcPreflightCodegen,
  runCandidateArtifactRepairBeforeOracle,
  runRsiGoal,
  runSocietyForNode,
  sanitizeCandidateCheckpointCandidates,
  selectCompoundableTools,
  shouldSkipFinalSinglePassVerification,
  submitVerifiedRecallSeed,
  taskInputHash,
  toolHealth,
  unlinkSync,
  verifiedMemory: { recallVerified: (...keys) => { const rec = verifiedMemory.recallVerified(...keys); return rec && ownField(rec, "sanitized") !== true ? rec : undefined; } }, // task-runtime labels recalls verified; sanitized projections are misses here
  verifiedRecallCandidate,
}, {
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CANDIDATE_POSTPROCESS_DEFERRED() { return CANDIDATE_POSTPROCESS_DEFERRED; },
  set CANDIDATE_POSTPROCESS_DEFERRED(value) { CANDIDATE_POSTPROCESS_DEFERRED = value; },
  get CANDIDATE_POSTPROCESS_LAST_DEFER_KEY() { return CANDIDATE_POSTPROCESS_LAST_DEFER_KEY; },
  set CANDIDATE_POSTPROCESS_LAST_DEFER_KEY(value) { CANDIDATE_POSTPROCESS_LAST_DEFER_KEY = value; },
  get CELL_COMMITTEE_STAFFED_TASK() { return CELL_COMMITTEE_STAFFED_TASK; },
  set CELL_COMMITTEE_STAFFED_TASK(value) { CELL_COMMITTEE_STAFFED_TASK = value; },
  get COMMITTEE_PRODUCER_PROOF_IN_FLIGHT() { return COMMITTEE_PRODUCER_PROOF_IN_FLIGHT; },
  set COMMITTEE_PRODUCER_PROOF_IN_FLIGHT(value) { COMMITTEE_PRODUCER_PROOF_IN_FLIGHT = value; },
  get COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY() { return COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY; },
  set COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY(value) { COMMITTEE_PRODUCER_PROOF_LAST_AUDIT_KEY = value; },
  get COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT() { return COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT; },
  set COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT(value) { COMMITTEE_PRODUCER_PROOF_LAST_CANDIDATE_COUNT = value; },
  get COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE() { return COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE; },
  set COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE(value) { COMMITTEE_PRODUCER_PROOF_LAST_UNPRODUCTIVE = value; },
  get COMMITTEE_PRODUCER_PROOF_PROMISE() { return COMMITTEE_PRODUCER_PROOF_PROMISE; },
  set COMMITTEE_PRODUCER_PROOF_PROMISE(value) { COMMITTEE_PRODUCER_PROOF_PROMISE = value; },
  get CURRENT_ACTIVE_ROLE_SPEC() { return CURRENT_ACTIVE_ROLE_SPEC; },
  set CURRENT_ACTIVE_ROLE_SPEC(value) { CURRENT_ACTIVE_ROLE_SPEC = value; },
  get CURRENT_CELL_COMMITTEE() { return CURRENT_CELL_COMMITTEE; },
  set CURRENT_CELL_COMMITTEE(value) { CURRENT_CELL_COMMITTEE = value; },
  get CURRENT_CELL_COMMITTEE_PROMPT() { return CURRENT_CELL_COMMITTEE_PROMPT; },
  set CURRENT_CELL_COMMITTEE_PROMPT(value) { CURRENT_CELL_COMMITTEE_PROMPT = value; },
  get CURRENT_CELL_COMMITTEE_RUNTIME() { return CURRENT_CELL_COMMITTEE_RUNTIME; },
  set CURRENT_CELL_COMMITTEE_RUNTIME(value) { CURRENT_CELL_COMMITTEE_RUNTIME = value; },
  get CURRENT_CELL_SCHEDULE() { return CURRENT_CELL_SCHEDULE; },
  set CURRENT_CELL_SCHEDULE(value) { CURRENT_CELL_SCHEDULE = value; },
  get CURRENT_CELL_SCHEDULE_PROMPT() { return CURRENT_CELL_SCHEDULE_PROMPT; },
  set CURRENT_CELL_SCHEDULE_PROMPT(value) { CURRENT_CELL_SCHEDULE_PROMPT = value; },
  get CURRENT_DELEGATE_SHARED_TOOLS() { return CURRENT_DELEGATE_SHARED_TOOLS; },
  set CURRENT_DELEGATE_SHARED_TOOLS(value) { CURRENT_DELEGATE_SHARED_TOOLS = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get CURRENT_TASK_ABORT_CONTROLLER() { return CURRENT_TASK_ABORT_CONTROLLER; },
  set CURRENT_TASK_ABORT_CONTROLLER(value) { CURRENT_TASK_ABORT_CONTROLLER = value; },
  get EARLY_CERTIFY_IN_FLIGHT() { return EARLY_CERTIFY_IN_FLIGHT; },
  set EARLY_CERTIFY_IN_FLIGHT(value) { EARLY_CERTIFY_IN_FLIGHT = value; },
  get EARLY_LEDGERED_THIS_TASK() { return EARLY_LEDGERED_THIS_TASK; },
  set EARLY_LEDGERED_THIS_TASK(value) { EARLY_LEDGERED_THIS_TASK = value; },
  get EXIT_AFTER_TASK_REASON() { return EXIT_AFTER_TASK_REASON; },
  set EXIT_AFTER_TASK_REASON(value) { EXIT_AFTER_TASK_REASON = value; },
  get FORGED_THIS_ROUND() { return FORGED_THIS_ROUND; },
  set FORGED_THIS_ROUND(value) { FORGED_THIS_ROUND = value; },
  get INFRA_SKIP_THIS_TASK() { return INFRA_SKIP_THIS_TASK; },
  set INFRA_SKIP_THIS_TASK(value) { INFRA_SKIP_THIS_TASK = value; },
  get IN_EARLY_CERTIFY() { return IN_EARLY_CERTIFY; },
  set IN_EARLY_CERTIFY(value) { IN_EARLY_CERTIFY = value; },
  get LAST_EARLY_GRADED_COUNT() { return LAST_EARLY_GRADED_COUNT; },
  set LAST_EARLY_GRADED_COUNT(value) { LAST_EARLY_GRADED_COUNT = value; },
  get LAST_TRIANGULATION() { return LAST_TRIANGULATION; },
  set LAST_TRIANGULATION(value) { LAST_TRIANGULATION = value; },
  get LAST_VERIFY() { return LAST_VERIFY; },
  set LAST_VERIFY(value) { LAST_VERIFY = value; },
  get ORACLE_VERDICT_LEDGERED_THIS_TASK() { return ORACLE_VERDICT_LEDGERED_THIS_TASK; },
  set ORACLE_VERDICT_LEDGERED_THIS_TASK(value) { ORACLE_VERDICT_LEDGERED_THIS_TASK = value; },
  get REJECTED_CANDIDATE_ARTIFACTS() { return REJECTED_CANDIDATE_ARTIFACTS; },
  set REJECTED_CANDIDATE_ARTIFACTS(value) { REJECTED_CANDIDATE_ARTIFACTS = value; },
  get SWE_CLEAN_PATCH_QUEUED_TASK() { return SWE_CLEAN_PATCH_QUEUED_TASK; },
  set SWE_CLEAN_PATCH_QUEUED_TASK(value) { SWE_CLEAN_PATCH_QUEUED_TASK = value; },
  get TASK_ABORT_LEDGER_IN_PROGRESS() { return TASK_ABORT_LEDGER_IN_PROGRESS; },
  set TASK_ABORT_LEDGER_IN_PROGRESS(value) { TASK_ABORT_LEDGER_IN_PROGRESS = value; },
  get TASK_DISPOSERS() { return TASK_DISPOSERS; },
  set TASK_DISPOSERS(value) { TASK_DISPOSERS = value; },
  get TB2_PASSING_CONTAINER_QUEUED_TASK() { return TB2_PASSING_CONTAINER_QUEUED_TASK; },
  set TB2_PASSING_CONTAINER_QUEUED_TASK(value) { TB2_PASSING_CONTAINER_QUEUED_TASK = value; },
  get TB2_SOCIETY_STAFFED_TASK() { return TB2_SOCIETY_STAFFED_TASK; },
  set TB2_SOCIETY_STAFFED_TASK(value) { TB2_SOCIETY_STAFFED_TASK = value; },
  get TRIANGULATED() { return TRIANGULATED; },
  set TRIANGULATED(value) { TRIANGULATED = value; },
  get TRIANGULATION_IN_FLIGHT() { return TRIANGULATION_IN_FLIGHT; },
  set TRIANGULATION_IN_FLIGHT(value) { TRIANGULATION_IN_FLIGHT = value; },
  get USED_FORGED_THIS_TASK() { return USED_FORGED_THIS_TASK; },
  set USED_FORGED_THIS_TASK(value) { USED_FORGED_THIS_TASK = value; },
  get WON_THIS_TASK() { return WON_THIS_TASK; },
  set WON_THIS_TASK(value) { WON_THIS_TASK = value; },
  get WORKED_ASSIGNEES() { return WORKED_ASSIGNEES; },
  set WORKED_ASSIGNEES(value) { WORKED_ASSIGNEES = value; },
  get forge() { return forge; },
  set forge(value) { forge = value; },
  get meshBus() { return meshBus; },
  set meshBus(value) { meshBus = value; },
  get verifyNode() { return verifyNode; },
  set verifyNode(value) { verifyNode = value; },
});

async function runOrgOnTaskWithRotationWall(task) {
  if (!taskRotationActiveFor(task)) return await runOrgOnTask(task);
  const wallMs = rotationTaskCellWallMs({ matrixV2: MATRIX_V2, benchmark: task && task.benchmark, env: process.env });
  if (!wallMs) return await runOrgOnTask(task);
  let timer = null;
  const startedAt = Date.now();
  const taskRun = runOrgOnTask(task);
  taskRun.catch(() => {});
  try {
    return await Promise.race([
      taskRun,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("task-cell wall " + wallMs + "ms")), Math.max(1, Number(wallMs) || 1));
      }),
    ]);
  } catch (e) {
    const message = String(e && e.message ? e.message : e);
    if (!/^task-cell wall \d+ms\b/.test(message)) throw e;
    const elapsedMs = Date.now() - startedAt;
    console.log("[omega-org] TASK-CELL WALL EXIT (" + String(task && task.benchmark || "?") + " " + String(task && task.id || "?") + ") reason=" + message + " elapsedMs=" + elapsedMs + " — ledgering skip then restarting worker.");
    appendOrgAudit({
      ts: new Date().toISOString(),
      kind: "task-cell-wall-exit",
      benchmark: task && task.benchmark,
      task: task && task.id,
      team: process.env.TEAM_ID || "0",
      reason: message,
      elapsedMs,
      matrixV2: MATRIX_V2,
    });
    TASK_ABORT_LEDGER_IN_PROGRESS = true;
    try {
      await appendMemberWallExitLedger({
        task,
        assignee: "task-cell",
        subtaskId: "rotation-wall",
        reason: message,
        abortKind: "task-cell-wall",
        abortLabel: "task-cell wall",
      });
    } catch (ledgerErr) {
      console.log("[omega-org] TASK-CELL WALL ledger error (" + String(task && task.benchmark || "?") + " " + String(task && task.id || "?") + "): " + String(ledgerErr && ledgerErr.message ? ledgerErr.message : ledgerErr).slice(0, 180));
    }
    // DURABLE VERDICT (2026-07-03 review fix): this exit path skips the main-loop recordVerdict,
    // so without this an ORDERLY wall skip counted as an activation-without-verdict and three
    // wall exits crash-loop-blacklisted the task permanently.
    try { if (TASK_ATTEMPT_STORE) TASK_ATTEMPT_STORE.recordVerdict(taskRotationKey(task) || String(task && task.id || ""), { skipped: true }); } catch {}
    try { await drainTaskDisposers(); } catch {}
    await sleep(25);
    process.exit(124);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const { buildCurrentTaskBatchPrompt, freshCoverageStatusCovered, freshCoverageStatusMap, freshCoveredTaskKeySet, rebuildFleetPersistQueue, releaseActiveTask, taskCoverageKey, taskFromQueueItem, taskRotationActiveFor, tryClaimActiveTask } = createFleetQueueRuntime({
  ARC_DIR,
  loadArcTaskFile,
  BRAIN,
  FLEET_FRESH_COVERAGE,
  FLEET_RECALL_PROBE_TASKS,
  MATRIX_V2,
  NUM_TEAMS,
  ORG_LEDGER,
  SELECTED_BENCHMARKS,
  SMOKE,
  TEAM_ID,
  benchmarkFairQueue,
  benchmarkFairTieredQueue,
  buildElasticTaskTree,
  buildSocietyWorkboard,
  buildTaskBatchTree,
  createTaskCellContexts,
  currentFleetRunStartedAtIso,
  goalKeyOf,
  heavyRuntimeBudgetMs,
  heavyRuntimeMs,
  ledgerOracleForProgress,
  loadJSON,
  planSocietyWorkboard,
  planTaskCellCapacity,
  readFileSync,
  recordTaskLifecycleOrgan,
  renderElasticTaskTreePrompt,
  renderSocietyWorkboardPrompt,
  renderTaskBatchTreePrompt,
  renderTaskCellCapacityPrompt,
  renderTaskCellContextPrompt,
  roster,
  taskBatchTreeStats,
  taskInputHash,
  taskRotationEnabled,
  taskRotationKey,
  treeRecordKey,
  verifiedMemory,
  withBrainFileLock,
  writeJSONAtomic,
}, {
  get CURRENT_GENERATION() { return CURRENT_GENERATION; },
  set CURRENT_GENERATION(value) { CURRENT_GENERATION = value; },
});

// ============================================================================
// PARALLEL GIT-LINEAGE POPULATION  (evolveBranchPopulation + createGitBranchStore + lineageLedger organ #6)
//
// Each version is its OWN git branch in a DEDICATED population repo. A BranchVariant's GENOME = the set
// of forged-tool ids it carries. Each generation: EVALUATE every branch (run the org-with-that-toolset on a
// benchmark batch → {successRate, sampleSize}) → CULL via survival-pressure → survivors REPRODUCE by forking
// off their parent branch (branchStore.fork, which writes+VERIFIES the forged caps fail-closed) inheriting
// genome + mutation. evolveBranchPopulation returns offspringByGeneration but NO lineage record, so we seal the
// tamper-evident hash-DAG ourselves with the grounded lineageLedger (commitGeneration + verify).
// ============================================================================
const { consolidateLibrary, mcnemarPromote, runEvalChild, runPopulationGeneration, runPromotionGate, runSelfVersioning } = createEvolutionRuntime({
  ARC_DIR,
  loadArcTaskFile,
  ARGV,
  BRAIN,
  CTX,
  GENOME,
  GIT_LINEAGE_SMOKE,
  LINEAGE_LEDGER_FILE,
  LIVE_REPO,
  MISSION,
  MODEL,
  POP_REPO,
  POP_WORKTREES,
  ROSTER_IDS,
  SMOKE,
  TEAM_ID,
  THIS_FILE,
  betaBinomialOneSidedBF,
  createGitBranchStore,
  createInMemoryBranchStore,
  ensurePopulationRepo,
  evolveBranchPopulation,
  ex,
  execFileP,
  forgeStore,
  gitOut,
  libraryBaseRate,
  lineageLedger,
  loadJSON,
  mkdirSync,
  provider,
  readFileSync,
  recursivelySelfImprove,
  resolve,
  rmSync,
  runAgent,
  runOrgOnTask,
  safeLineageRef,
  stableKeyHash,
  stampOmegaSchemaVersion,
  toolContribution,
  verifiedMemory,
  withOmegaMemberMemory,
  writeFileSync,
}, {
  get CURRENT_BRANCH_REF() { return CURRENT_BRANCH_REF; },
  set CURRENT_BRANCH_REF(value) { CURRENT_BRANCH_REF = value; },
  get CURRENT_GENERATION() { return CURRENT_GENERATION; },
  set CURRENT_GENERATION(value) { CURRENT_GENERATION = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get FORGED_THIS_ROUND() { return FORGED_THIS_ROUND; },
  set FORGED_THIS_ROUND(value) { FORGED_THIS_ROUND = value; },
  get POP_RUN_SEQ() { return POP_RUN_SEQ; },
  set POP_RUN_SEQ(value) { POP_RUN_SEQ = value; },
  get _toolHealthByName() { return _toolHealthByName; },
  set _toolHealthByName(value) { _toolHealthByName = value; },
});
// Deterministic proof of the gate's DECISION LOGIC (no spend): the sample-aware bar must PROMOTE on a clear
// differential and HOLD on noise/tie/champion-better — including correctly HOLDING when a small-sample lead is
// within chance. This validates fail-closedness without any model calls.
const { exportTraces, runBayesGateSelftest, runConsolidateWiringSelftest, runContribPruneSelftest, runCoverageWindowSelftest, runGateAllowlistCheck, runGenomeApplySelftest, runPassAtOneSelftest, runPopulationSelftest, runPromotionGateLive, runPromotionGateSelftest } = createRuntimeSelftests({
  ARC_DIR,
  InMemoryForgedToolStore,
  SMOKE,
  allocateReplicas,
  betaBinomialOneSidedBF,
  commitForGrading,
  consolidateLibrary,
  core,
  forgeStore,
  freshCoverageStatusCovered,
  freshCoverageStatusMap,
  freshCoveredTaskKeySet,
  libraryBaseRate,
  mcnemarPromote,
  readdirSync,
  recombineGenomes,
  runPromotionGate,
  selectVersionForTeam,
  tool,
  toolContribution,
  traceFile,
  upsertVersion,
  wilsonInterval,
}, {
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get _isGenomeExcludedTool() { return _isGenomeExcludedTool; },
  set _isGenomeExcludedTool(value) { _isGenomeExcludedTool = value; },
  get _toolId() { return _toolId; },
  set _toolId(value) { _toolId = value; },
  get applyGenomeToLiveSelection() { return applyGenomeToLiveSelection; },
  set applyGenomeToLiveSelection(value) { applyGenomeToLiveSelection = value; },
  get pruneDroppedTools() { return pruneDroppedTools; },
  set pruneDroppedTools(value) { pruneDroppedTools = value; },
  get resetGenomeSelectionCaches() { return resetGenomeSelectionCaches; },
  set resetGenomeSelectionCaches(value) { resetGenomeSelectionCaches = value; },
  get selectRelevantTools() { return selectRelevantTools; },
  set selectRelevantTools(value) { selectRelevantTools = value; },
});

// CONTINUOUS RSI: the org pulls tasks, forges real tools, evolves a git-branch population, and (gated)
// rewrites its own source. STOPS on: stop-file, OMEGA_ORG_MAX_TASKS, recommendPersistence dropping all tasks,
// or kill. Forged tools + verified memory PERSIST in omega-brain.
const main = createFleetLoop({
  ADAPTERS,
  ANDON_WINDOW,
  ARC_DIR,
  loadArcTaskFile,
  BRAIN,
  CANDIDATE_CHECKPOINT_FILE,
  CANDIDATE_CHECKPOINT_RESUME_TARGET,
  CTX,
  FLEET_FRESH_COVERAGE,
  FLEET_IDLE_MS,
  FLEET_LANE_LABEL,
  FLEET_PERSIST,
  GENOME,
  LINEAGE_DAG_FILE,
  MATRIX_V2,
  MISSION,
  NUM_TEAMS,
  ORACLES,
  RUN_OUTPUT_ROOT,
  SELECTED_BENCHMARKS,
  SMOKE,
  TASK_OVERRIDE,
  TEAM_ID,
  THIS_FILE,
  _withTimeout,
  activeGoals,
  andonShouldStop,
  appendBenchmarkLedger,
  appendFileSync,
  appendOrgAudit,
  appendTeamRoomNote,
  appendToolForgeWitness,
  appendWorkboardResult,
  applyGenomeToLiveSelection,
  applyRotationCooldown,
  beginTaskLifecycleOrgans,
  buildCurrentTaskBatchPrompt,
  buildForge,
  checkpointResumeBypassDecision,
  consolidateLibrary,
  currentFleetRunStartedAtIso,
  drainTaskDisposers,
  emitOrganActivationProofAudit,
  existsSync,
  exportTraces,
  filterBenchmarkLists,
  forgeStore,
  freshCoverageStatusMap,
  goalStamp,
  governance,
  heavyRuntimeBudgetMs,
  heavyRuntimeMs,
  isHeavyRuntimeBenchmark,
  loadGenomePopulation,
  loadJSON,
  matrixIdleSourceActuationKey,
  matrixMissionLaneForRuntime,
  matrixPreferredGoalIds,
  openTaskAttemptStore,
  persistMatrixIdleSourceActuationFindings,
  persistOrgMeshSnapshot,
  planSelfHeal,
  prioritizeCandidateCheckpointResumeQueue,
  pruneDroppedTools,
  qaHealthCheck,
  readFileSync,
  readdirSync,
  rebuildFleetPersistQueue,
  recombineGenomes,
  recommendPersistence,
  recordGenomeVersion,
  recordTaskLifecycleOrgan,
  releaseActiveTask,
  reliabilityScore,
  resolve,
  roster,
  runOrgOnTaskWithRotationWall,
  runPopulationGeneration,
  runPromotionGate,
  runSelfVersioning,
  runSocietyForNode,
  selectRunnableActiveGoal,
  selectVersionForTeam,
  selectedBenchmarkAllows,
  shouldDeferForCooldown,
  shouldRepair,
  sleep,
  stampOmegaSchemaVersion,
  taskAttemptRotationDecision,
  taskCoverageKey,
  taskFromQueueItem,
  taskRotationActiveFor,
  taskRotationKey,
  tryClaimActiveTask,
  unlinkSync,
  updateSharedConsciousness,
  writeFileSync,
}, {
  get ANDON_TRIPPED() { return ANDON_TRIPPED; },
  set ANDON_TRIPPED(value) { ANDON_TRIPPED = value; },
  get CANDIDATES() { return CANDIDATES; },
  set CANDIDATES(value) { CANDIDATES = value; },
  get CURRENT_GENERATION() { return CURRENT_GENERATION; },
  set CURRENT_GENERATION(value) { CURRENT_GENERATION = value; },
  get CURRENT_MATRIX_GOAL() { return CURRENT_MATRIX_GOAL; },
  set CURRENT_MATRIX_GOAL(value) { CURRENT_MATRIX_GOAL = value; },
  get CURRENT_TASK() { return CURRENT_TASK; },
  set CURRENT_TASK(value) { CURRENT_TASK = referenceFreeTask(value); },
  get CURRENT_TASK_BATCH_PROMPT() { return CURRENT_TASK_BATCH_PROMPT; },
  set CURRENT_TASK_BATCH_PROMPT(value) { CURRENT_TASK_BATCH_PROMPT = value; },
  get CURRENT_TASK_BATCH_STATS() { return CURRENT_TASK_BATCH_STATS; },
  set CURRENT_TASK_BATCH_STATS(value) { CURRENT_TASK_BATCH_STATS = value; },
  get EXIT_AFTER_TASK_REASON() { return EXIT_AFTER_TASK_REASON; },
  set EXIT_AFTER_TASK_REASON(value) { EXIT_AFTER_TASK_REASON = value; },
  get FORGED_THIS_ROUND() { return FORGED_THIS_ROUND; },
  set FORGED_THIS_ROUND(value) { FORGED_THIS_ROUND = value; },
  get LAST_TRIANGULATION() { return LAST_TRIANGULATION; },
  set LAST_TRIANGULATION(value) { LAST_TRIANGULATION = value; },
  get REJECTED_CANDIDATE_ARTIFACTS() { return REJECTED_CANDIDATE_ARTIFACTS; },
  set REJECTED_CANDIDATE_ARTIFACTS(value) { REJECTED_CANDIDATE_ARTIFACTS = value; },
  get TASK_ATTEMPT_STORE() { return TASK_ATTEMPT_STORE; },
  set TASK_ATTEMPT_STORE(value) { TASK_ATTEMPT_STORE = value; },
  get WORKED_ASSIGNEES() { return WORKED_ASSIGNEES; },
  set WORKED_ASSIGNEES(value) { WORKED_ASSIGNEES = value; },
  get forge() { return forge; },
  set forge(value) { forge = value; },
  get meshBus() { return meshBus; },
  set meshBus(value) { meshBus = value; },
});

// ── FAILURE-MEMORY SELF-TEST (hermetic, no Gemini spend) — proves the WRITE→DISK→READ→INJECT path + dedup/salience
//    + cross-team merge against the REAL File-backed twin + the REAL recordFailure/merge code (not a re-implementation). ──
async function runFailmemSelftest() {
  const out = (s) => console.log("[failmem-selftest] " + s);
  const task = { benchmark: "arc", id: "selftest-task", train: [{ input: [[1]], output: [[2]] }], test: [{ input: [[3]], output: [[4]] }] };
  // 1) WRITE a failure with an EXECUTION-derived reason (res.reason — never an LLM opinion).
  recordFailure(task, { ok: false, reason: "ARC oracle: no proposed program reproduced all train outputs — the transformation rule is wrong" }, [{ by: "engineer", code: "def solve(grid):\n    return grid  # identity — wrong" }]);
  // 2) WRITE a SECOND distinct dead-end for the SAME task (different approach).
  recordFailure(task, { ok: false, reason: "ARC oracle: reproduced TRAIN but FAILED held-out TEST" }, [{ by: "re_performer", code: "def solve(grid):\n    return [[c+1 for c in r] for r in grid]  # +1 — overfits train" }]);
  // 3) RE-WALK the FIRST dead-end → must bump count (salience), NOT add a duplicate row.
  recordFailure(task, { ok: false, reason: "ARC oracle: no proposed program reproduced all train outputs — the transformation rule is wrong" }, [{ by: "reviewer", code: "def solve(grid):\n    return grid  # identity — wrong" }]);
  // 4) READ BACK from DISK (fresh File instance → proves durability across the would-be restart).
  const fresh = new FileVerifiedTreeMemory(FAILMEM_FILE);
  const rec = fresh.recallVerified(goalKeyOf(task.benchmark + ":" + task.id), taskInputHash(task));
  if (!rec || !Array.isArray(rec.output)) { out("FAIL — no FailureCase persisted to " + FAILMEM_FILE); process.exit(1); }
  out("WROTE " + FAILMEM_FILE);
  out("read-back: " + rec.output.length + " distinct approach(es) under (goalKey,inputHash); evidence='" + String(rec.evidence).slice(0, 60) + "...'");
  for (const a of rec.output) out("  • count=" + a.count + " reason(EXEC)='" + String(a.reason).slice(0, 50) + "' approach='" + String(a.approach).slice(0, 40).replace(/\n/g, " ") + "'");
  const dedupOk = rec.output.length === 2, salienceOk = rec.output.some((a) => a.count === 2);
  out("DEDUP " + (dedupOk ? "OK (2 distinct, not 3)" : "BROKEN (" + rec.output.length + ")") + " · SALIENCE " + (salienceOk ? "OK (re-walked dead-end count=2)" : "BROKEN"));
  // 5) INJECT: reproduce the EXACT member-prompt do-not-repeat block the workerExecutor builds.
  const snap = failedMemory.snapshot().verified;
  const r2 = snap.find((r) => r && r.goalKey === goalKeyOf(task.benchmark + ":" + task.id) && r.inputHash === taskInputHash(task));
  const list = r2 && Array.isArray(r2.output) ? [...r2.output].sort((a, b) => (b.count || 1) - (a.count || 1)).slice(0, 6) : [];
  const block = list.length ? ("PAST FAILURES on THIS task — DEAD-ENDS an EXECUTION oracle already REFUTED. Do NOT repeat:\n" + list.map((a, i) => (i + 1) + ". approach: " + String(a.approach).slice(0, 80).replace(/\s+/g, " ") + " | rejected: " + String(a.reason).slice(0, 50) + (a.count > 1 ? " [re-tried " + a.count + "×]" : "")).join("\n")) : "";
  out("INJECT BLOCK a matching member prompt RECEIVES:\n----\n" + block + "\n----");
  // 6) DE-ORPHAN proof: memory.jsonl has a live reader.
  out("memory.jsonl live reader: INSIGHTS=" + INSIGHTS.length + " parsed; recallInsights(task) returned " + recallInsights(task, "ARC grid transformation", 4).length + " relevant.");
  if (dedupOk && salienceOk && block) out("ACCEPTANCE: PASS (write→disk→read→dedup→salience→inject all green).");
  else { out("ACCEPTANCE: FAIL"); process.exit(1); }
}

function runRuntimeSecurityPolicySelftest() {
  const names = (tools) => new Set((Array.isArray(tools) ? tools : []).map((entry) => toolNameOfDef(entry)).filter(Boolean));
  const defaultTools = names(coreBasicTools({ tool, ENV: {}, bench: "matrix" }));
  const cases = [
    ["live forged-code compilation is disabled without unsafe double opt-in", FORGE_CODE_EXECUTION_ON === false],
    ["unsafe local forge sandbox is disabled without unsafe double opt-in", FORGE_SANDBOX_ON === false],
    ["host Python is disabled without unsafe double opt-in", HOST_PYTHON_EXECUTION_ON === false],
    ["matrix lane never receives host Python", hostPythonExecutionAllowed("matrix") === false],
    ["SWE lane never receives host Python", hostPythonExecutionAllowed("swe") === false],
    ["TB2 lane never receives host Python", hostPythonExecutionAllowed("tb2") === false],
    ["adapter host Python tool is removed when disabled", filterHostPythonTools([{ name: "run_python" }, { name: "propose_solution" }], false).map(toolNameOfDef).join(",") === "propose_solution"],
    ["disabled forge does not compile persisted records", buildForge() === null],
    ["matrix lane has no host shell by default", !defaultTools.has("run_bash")],
    ["matrix lane has no host file editor by default", !defaultTools.has("edit_file")],
  ];
  let all = true;
  for (const [name, ok] of cases) {
    all = all && ok;
    console.log((ok ? "PASS" : "FAIL") + " — " + name);
  }
  console.log("[runtime-security-policy-selftest] " + (all ? "ALL PASS" : "FAILURES PRESENT"));
  return all;
}

function runStartupPreflightSelftest() {
  const securityOk = runRuntimeSecurityPolicySelftest();
  const meshOk = runMeshPersistenceSelftest();
  const ok = securityOk && meshOk;
  console.log("[startup-preflight-selftest] " + (ok ? "ALL PASS" : "FAILURES PRESENT"));
  return ok;
}

// Candidate mode runs the normal main() only: a self-test, the promotion gate and the eval child are gate-side entries and fail closed here.
const CANDIDATE_REFUSED_ENTRY = CANDIDATE && (FAILMEM_SELFTEST || process.env.OMEGA_ORG_EVAL_CHILD === "1" || ARGV.some((arg) => /^--(.*selftest|gate-live|gate-allowlist-check)$/.test(arg)));
// EVAL-CHILD entry (spawned by the self-versioning evaluator) vs normal main.
if (CANDIDATE_REFUSED_ENTRY) {
  console.error("[omega-org] candidate mode runs the benchmark loop only; this entry is gate-side");
  process.exit(2);
} else if (FAILMEM_SELFTEST) {
  runFailmemSelftest().then(() => process.exit(0)).catch((e) => { console.error("[failmem-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--gate-selftest")) {
  runPromotionGateSelftest().then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[gate-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--bayes-gate-selftest")) {
  Promise.resolve(runBayesGateSelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[bayes-gate-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--contrib-prune-selftest")) {
  Promise.resolve(runContribPruneSelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[contrib-prune-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--consolidate-wiring-selftest")) {
  Promise.resolve(runConsolidateWiringSelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[consolidate-wiring-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--coverage-selftest")) {
  Promise.resolve(runCoverageWindowSelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[coverage-window-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--security-policy-selftest")) {
  Promise.resolve(runRuntimeSecurityPolicySelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[runtime-security-policy-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--mesh-persistence-selftest")) {
  Promise.resolve(runMeshPersistenceSelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[mesh-persistence-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--startup-preflight-selftest")) {
  Promise.resolve(runStartupPreflightSelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[startup-preflight-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--passatone-selftest")) {
  Promise.resolve(runPassAtOneSelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[passatone-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--genome-apply-selftest")) {
  Promise.resolve(runGenomeApplySelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[genome-apply-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--population-selftest")) {
  Promise.resolve(runPopulationSelftest()).then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[population-selftest] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--gate-allowlist-check")) {
  runGateAllowlistCheck().then((ok) => process.exit(ok ? 0 : 1)).catch((e) => { console.error("[gate-allowlist] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (ARGV.includes("--gate-live")) {
  runPromotionGateLive().then((r) => { console.log("[gate-live] DONE " + JSON.stringify({ promote: r.promote, promoted: r.promoted, generation: r.generation, b: r.b, c: r.c, p: r.p })); process.exit(0); }).catch((e) => { console.error("[gate-live] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
} else if (process.env.OMEGA_ORG_EVAL_CHILD === "1") {
  runEvalChild().then(() => process.exit(0)).catch((e) => { console.error("EVAL_CHILD FATAL:", e && e.message); console.log("EVAL_RESULT " + JSON.stringify({ fitness: 0 })); process.exit(0); });
} else {
  main().then(() => process.exit(0)).catch((e) => { console.error("[omega-org] FATAL:", e && e.stack ? e.stack : e); process.exit(1); });
}

// ownField is imported with the other trusted dependencies before editable modules.


function mergeVerifiedWinner(prior, incoming) {
  const merged = { ...(prior || {}), ...incoming, hits: Math.max(Number(prior && ownField(prior, "hits") || 0), Number(ownField(incoming, "hits") || 0)) };
  // A new complete execution supersedes the old projection status, not its identities/receipts. Reusing a projection
  // cannot clear its marker. Nor can a partial winner certify a content alias retained from a sanitized predecessor.
  let sanitized = ownField(incoming, "sanitized") === true;
  if (prior && ownField(prior, "sanitized") === true) {
    for (const name of BRAIN_REDACTION.contentFields) {
      if (ownField(incoming, name) === undefined && ownField(prior, name) !== undefined) sanitized = true;
    }
  }
  if (sanitized) merged.sanitized = true;
  else delete merged.sanitized;
  // Retained legacy aliases may never have been masked. Project the assembled content before it reaches the writer.
  return core.redactVerifiedRecord(merged, BRAIN_REDACTION.redactValues, BRAIN_REDACTION.contentFields);
}
