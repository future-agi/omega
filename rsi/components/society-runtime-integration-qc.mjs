#!/usr/bin/env node
// society-runtime-integration-qc - feature-level proof for the society runtime.
//
// This is read-only proof plumbing for the user's "all organs/memory/genome/mesh"
// requirement. It joins source hooks with current runtime artifacts so a broad
// organ-active count is not mistaken for behavioral proof.

import { fileURLToPath } from "node:url";
import { csvEscape } from "./proof-csv.mjs";

export const SOCIETY_RUNTIME_INTEGRATION_QC_PROTOCOL = "omega-society-runtime-integration-qc/v0";

export const SOCIETY_RUNTIME_INTEGRATION_QC_COLUMNS = [
  "feature_id",
  "layer",
  "owner_requirement",
  "implementation_files",
  "wiring_status",
  "runtime_status",
  "proof_status",
  "evidence",
  "gap_or_next_probe",
];

const FEATURE_SPECS = [
  {
    id: "verified-win-memory",
    layer: "memory",
    ownerRequirement: "Execution-verified wins persist into shared memory and can be recalled without counting as fresh wins.",
    files: ["rsi/runtime/omega-org.mjs"],
    checks: [["rsi/runtime/omega-org.mjs", "FileVerifiedTreeMemory", "verifiedMemory.saveVerified", "recallVerified"]],
    runtime: "artifact:verified-tree",
    runtimeGap: "Verified memory is populated. Fresh benchmark lift still requires new oracle passes, not replayed memory rows.",
  },
  {
    id: "failure-memory",
    layer: "memory",
    ownerRequirement: "Rejected attempts persist as failure memory so the society can avoid repeating refuted paths.",
    files: ["rsi/runtime/omega-org.mjs"],
    checks: [["rsi/runtime/omega-org.mjs", "failedMemory", "recordFailure", "failed-tree.json"]],
    runtime: "artifact:failed-tree",
    runtimeGap: "Failure memory is populated. Next proof is reduced repeated-failure rate on rotated hard tasks.",
  },
  {
    id: "insight-memory-jsonl",
    layer: "memory",
    ownerRequirement: "Solved examples write transferable insights and future cells have a live reader for them.",
    files: ["rsi/runtime/omega-org.mjs"],
    checks: [["rsi/runtime/omega-org.mjs", "memory.jsonl", "recallInsights", "memoryRemember"]],
    runtime: "artifact:memory-jsonl",
    runtimeGap: "Insight memory is populated. The transfer filter must keep exact artifacts out of cross-task recall.",
  },
  {
    id: "associative-runtime-recall",
    layer: "memory",
    ownerRequirement: "Cells recall task-relevant memory through activation/keyword fallback instead of raw transcript replay.",
    files: ["rsi/runtime/omega-org.mjs", "rsi/components/runtime-recall-bridge.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "createRuntimeRecallBridge", "brainMemory", "context-events.jsonl"],
      ["rsi/components/runtime-recall-bridge.mjs", "recallTransferableMemories", "sameBenchmark", "fallbackRecall"],
    ],
    runtime: "context:runtime_recall",
  },
  {
    id: "memory-transfer-filter",
    layer: "memory",
    ownerRequirement: "Memory transfer keeps reusable method text while stripping exact answers, patches, code bodies, and large grids.",
    files: ["rsi/components/memory-transfer-filter.mjs", "rsi/components/runtime-recall-bridge.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/memory-transfer-filter.mjs", "MEMORY_TRANSFER_FILTER_PROTOCOL", "EXACT_FIELDS", "generalizeText"],
      ["rsi/components/runtime-recall-bridge.mjs", "MEMORY_TRANSFER_FILTER_PROTOCOL", "sanitizeRecallText"],
      ["rsi/runtime/omega-org.mjs", "generalizeText", "exact answer omitted"],
    ],
    runtime: "context:memory_transfer_filter",
  },
  {
    id: "member-context-manager",
    layer: "context",
    ownerRequirement: "Each member gets dynamic context assembly, recall, admission, and compaction events instead of a fixed giant prompt.",
    files: ["rsi/components/member-context-manager.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/member-context-manager.mjs", "memberContextPolicy", "context_assembled", "admission_pointer"],
      ["rsi/runtime/omega-org.mjs", "createMemberContextManager", "context-events.jsonl"],
    ],
    runtime: "context:context_assembled",
  },
  {
    id: "context-admission-gate",
    layer: "context",
    ownerRequirement: "Large tool results enter member context through bounded pointers/expansions instead of raw transcript growth.",
    files: ["rsi/components/member-context-manager.mjs", "packages/core/src/context-admission.ts"],
    checks: [
      ["rsi/components/member-context-manager.mjs", "ContextAdmissionGate", "admission_pointer", "admitFullMaxChars"],
      ["packages/core/src/context-admission.ts", "OMEGA_CONTEXT_ADMISSION_PROTOCOL", "admission_pointer", "expand"],
    ],
    runtime: "context:any:admission_pointer,admission_expand,admission_promoted",
  },
  {
    id: "context-compaction-ledger",
    layer: "context",
    ownerRequirement: "Context compaction has honest generated/adopted/rejected/cooldown ledger rows, so paid summaries are not mistaken for real shrinkage.",
    files: ["rsi/components/member-context-manager.mjs", "packages/core/src/runtime-context-manager.ts"],
    checks: [
      ["rsi/components/member-context-manager.mjs", "compact_summary", "compact_adopted", "compact_rejected"],
      ["packages/core/src/runtime-context-manager.ts", "reviewTurn", "compactedMessages", "RuntimeContextManager"],
    ],
    runtime: "context:any:compact_adopted,compact_rejected,compact_cooldown_skip,compact_summary_failed",
  },
  {
    id: "member-goal-stack",
    layer: "context",
    ownerRequirement: "Cells can keep explicit per-run subgoals in context and update them through the reserved omega_subgoal tool.",
    files: ["rsi/components/member-context-manager.mjs", "packages/core/src/goal-stack.ts", "packages/core/src/runtime.ts"],
    checks: [
      ["rsi/components/member-context-manager.mjs", "GoalStack", "goalStack", "goal_stack"],
      ["packages/core/src/goal-stack.ts", "OMEGA_GOAL_STACK_PROTOCOL", "stalledFrames", "render"],
      ["packages/core/src/runtime.ts", "OMEGA_SUBGOAL_TOOL_NAME", "goalStackDepth", "omega_subgoal"],
    ],
    runtime: "context:goal_stack",
    runtimeGap: "Structured goal-stack telemetry is active. Next proof is that subgoal use improves role artifact quality on hard TB2/SWE probes.",
  },
  {
    id: "activation-memory-store",
    layer: "memory",
    ownerRequirement: "The layered brain memory store exists as durable activation memory, separate from JSON transcript replay.",
    files: ["rsi/components/brain-memory.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/brain-memory.mjs", "spreading activation", "consolidate", "workingSetEvict"],
      ["rsi/runtime/omega-org.mjs", "brain.sqlite", "brainMemory", "retrieve"],
    ],
    runtime: "artifact:brain-sqlite",
    runtimeGap: "Durable activation memory exists and recall rows use source=activation. Next proof is benchmark lift from activation recall.",
  },
  {
    id: "omega-design-context",
    layer: "context",
    ownerRequirement: "Cells receive the architecture/transcript-derived organ map and flow guide with long-context budget control.",
    files: ["rsi/components/omega-design-context.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/omega-design-context.mjs", "OMEGA ORGAN AND FLOW GUIDE", "DEFAULT_CONTEXT_WINDOW_MAX_TOKENS = 1000000"],
      ["rsi/runtime/omega-org.mjs", "appendOmegaDesignContextToInstructions", "omega-design-context"],
    ],
    runtime: "audit:omega-design-context",
  },
  {
    id: "tool-use-pressure",
    layer: "tools",
    ownerRequirement: "Cells receive live ledger/store evidence when the society is not turning repeated work into reusable tools.",
    files: ["rsi/components/tool-use-pressure.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/organ-catalog.mjs"],
    checks: [
      ["rsi/components/tool-use-pressure.mjs", "TOOL_USE_PRESSURE_PROTOCOL", "buildToolUsePressure", "forge_tool"],
      ["rsi/runtime/omega-org.mjs", "buildToolUsePressure", "_toolUsePressureBlock", "tool-use-pressure"],
      ["rsi/components/organ-catalog.mjs", "tool-use-pressure", "requests-new-capability"],
    ],
    runtime: "audit:tool-use-pressure",
    runtimeGap: "Tool-use pressure reaches member context. Next proof is useful non-placeholder forged tools used and credited on TB2/SWE tasks.",
  },
  {
    id: "tool-forge-preflight",
    layer: "tools",
    ownerRequirement: "Tool-focused roles under pressure make a reuse/forge decision before long direct execution loops.",
    files: ["rsi/components/tool-forge-preflight.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/organ-catalog.mjs"],
    checks: [
      ["rsi/components/tool-forge-preflight.mjs", "TOOL_FORGE_PREFLIGHT_PROTOCOL", "buildToolForgePreflight", "observeToolForgePreflightCall"],
      ["rsi/runtime/omega-org.mjs", "buildToolForgePreflight", "_toolForgePreflightBlock", "wrapToolsWithToolForgePreflight"],
      ["rsi/components/organ-catalog.mjs", "tool-forge-preflight", "forces-early-tool-decision"],
    ],
    runtime: "audit:tool-forge-preflight",
    runtimeGap: "Preflight reaches member context and blocks direct work until search. Next proof is a real tool-call-witness and useful tool reuse.",
  },
  {
    id: "pressure-policy-control",
    layer: "control",
    ownerRequirement: "War/pressure signals should become bounded control policy rather than blind urgency or unlimited parallel work.",
    files: ["rsi/components/pressure-policy.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/organ-catalog.mjs"],
    checks: [
      ["rsi/components/pressure-policy.mjs", "OMEGA_PRESSURE_POLICY_PROTOCOL", "assessPressure", "pressurePolicy"],
      ["rsi/runtime/omega-org.mjs", "assessPressure", "pressurePolicy", "pressure-policy"],
      ["rsi/components/organ-catalog.mjs", "pressure-policy", "sets-pressure"],
    ],
    runtime: "audit:pressure-policy",
    runtimeGap: "Pressure policy is runtime-visible. Next proof is that its regime switch improves candidate quality on TB2/SWE, not only prompt/control shape.",
  },
  {
    id: "evolution-drives-control",
    layer: "control",
    ownerRequirement: "Survival, curiosity, anti-thrash, and imagination should be a reusable control organ that can change route under repeated failure.",
    files: ["rsi/components/evolution-drives.mjs", "rsi/runtime/omega-org.mjs", "rsi/components/organ-catalog.mjs"],
    checks: [
      ["rsi/components/evolution-drives.mjs", "survivalPressure", "antiThrashPenalty", "imagineConjectures"],
      ["rsi/runtime/omega-org.mjs", "antiThrashPenalty", "summarizeEvolutionDriveDecision", "evolution-drives"],
      ["rsi/components/organ-catalog.mjs", "evolution-drives", "curiosity", "imagination"],
    ],
    runtime: "audit:evolution-drives",
    runtimeGap: "Evolution-drive audit rows prove route-control activation. They do not yet prove every sub-drive, especially survival selection and imagination, changed behavior or improved pass@1.",
  },
  {
    id: "survival-pressure-selection",
    layer: "control",
    ownerRequirement: "Survival pressure should cull/reproduce between waves from measured fitness and resource scarcity, never kill useful slow work mid-task.",
    files: ["rsi/components/evolution-drives.mjs", "rsi/runtime/omega-org.mjs", "packages/core/src/society-runtime.ts", "packages/core/src/survival-pressure.ts"],
    checks: [
      ["rsi/components/evolution-drives.mjs", "survivalPressure", "budgetFrac", "fitness"],
      ["rsi/runtime/omega-org.mjs", "survivalPressureOptions", "survival-pressure-selection", "societyEvolutionApplications"],
      ["packages/core/src/society-runtime.ts", "applySurvivalSelectionAfterWave", "selectSurvivors", "societySurvivalArchive"],
      ["packages/core/src/survival-pressure.ts", "OMEGA_SURVIVAL_PRESSURE_PROTOCOL", "selectSurvivors", "reproduceSurvivor"],
    ],
    runtime: "audit:survival-pressure-selection",
    runtimeGap: "Survival selection is runtime-visible when the core applies a cull/reproduce step. Next proof is outcome lift from selected survivors/offspring.",
  },
  {
    id: "imagination-conjectures",
    layer: "reasoning",
    ownerRequirement: "The machine should be able to generate bold conjectures/hypotheses and refutation targets, not only repeat known tactics.",
    files: ["rsi/components/evolution-drives.mjs", "rsi/components/imagination-runtime.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/evolution-drives.mjs", "imagineConjectures", "conjecture", "refutation"],
      ["rsi/components/imagination-runtime.mjs", "IMAGINATION_RUNTIME_PROTOCOL", "buildImaginationRuntimePlan", "imaginationRuntimeAuditRow"],
      ["rsi/runtime/omega-org.mjs", "buildImaginationRuntimePlan", "_imaginationBlock", "imaginationRuntimeAuditRow"],
    ],
    runtime: "audit:imagination-conjectures",
    runtimeGap: "Imagination conjectures are runtime-visible when member prompts receive them. Next proof is role evidence showing a conjecture was tested and improved candidate quality.",
  },
  {
    id: "dynamic-priority-attention",
    layer: "control",
    ownerRequirement: "Matrix attention should move toward the largest live capability gap rather than fixed human priority constants.",
    files: ["rsi/components/dynamic-priority.mjs", "rsi/runtime/omega-matrix.mjs"],
    checks: [
      ["rsi/components/dynamic-priority.mjs", "DYNAMIC_PRIORITY_PROTOCOL", "repriorizeGoals", "priorityGap"],
      ["rsi/runtime/omega-matrix.mjs", "repriorizeGoalsFromLedger", "goal-repriorize", "DYNAMIC_PRIORITY_PROTOCOL"],
    ],
    runtime: "matrix-event:goal-repriorize",
    runtimeGap: "Dynamic priority is runtime-visible when Matrix autopilot cycles. Next proof is that attention shifts produce new unique TB2/SWE wins.",
  },
  {
    id: "lineage-memory",
    layer: "memory",
    ownerRequirement: "Each lineage can route and inherit memory separately while sharing the machine-level store.",
    files: ["rsi/components/lineage-memory.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/lineage-memory.mjs", "lineageReadChain", "routeMemoryKey", "promoteLineageMemory"],
      ["rsi/runtime/omega-org.mjs", "emitLineageMemoryActivation", "omega-lineage-memory/v0"],
    ],
    runtime: "audit:lineage-memory",
  },
  {
    id: "lineage-ledger",
    layer: "genome",
    ownerRequirement: "Lineage generations form a persistent tamper-evident hash DAG rather than a single overwritten generation.",
    files: ["rsi/components/lineage-ledger.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/lineage-ledger.mjs", "commitGeneration", "verify", "serialize"],
      ["rsi/runtime/omega-org.mjs", "lineageLedger(LINEAGE_LEDGER_FILE)", "commitGeneration", "serialize(LINEAGE_LEDGER_FILE)"],
    ],
    runtime: "artifact:lineage-ledger",
  },
  {
    id: "lineage-member-dispatch",
    layer: "genome",
    ownerRequirement: "Members can execute through their lineage/worktree ABI and report accepted candidates back to the society.",
    files: ["rsi/components/lineage-execution.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/lineage-execution.mjs", "buildLineageWorkerPayload", "lineageWorkerEnv", "parseLineageWorkerStdout"],
      ["rsi/runtime/omega-org.mjs", "lineage-member-dispatch", "lineageAgentId"],
    ],
    runtime: "audit:any:lineage-member-dispatch,lineage-worker-dispatch",
    runtimeGap: "Dispatch has runtime rows, but recent hard TB2/SWE proof still needs stronger child-lineage contribution quality.",
  },
  {
    id: "society-mesh-bus",
    layer: "mesh",
    ownerRequirement: "Members communicate through the shared society mesh instead of isolated one-agent task attempts.",
    files: ["rsi/runtime/omega-org.mjs"],
    checks: [["rsi/runtime/omega-org.mjs", "createSocietyMeshBus", "meshBus.send", "meshInboxSummary", "omega-org.mesh.json"]],
    runtime: "artifact:mesh",
    runtimeGap: "Mesh traffic exists. Next proof is richer substantive peer reasoning, not just protocol traffic.",
  },
  {
    id: "same-task-mesh-collaboration-proof",
    layer: "mesh",
    ownerRequirement: "For a hard task, mesh proof should join committee staffing, intent/outcome traffic, role evidence, candidate handoff, and oracle ledger rows for the same task cell.",
    files: ["rsi/components/mesh-collaboration-proof.mjs", "rsi/components/task-cell-evidence-quality.mjs", "scripts/probe-rsi-mesh-collaboration-proof.mjs"],
    checks: [
      ["rsi/components/mesh-collaboration-proof.mjs", "MESH_COLLABORATION_PROOF_PROTOCOL", "buildMeshCollaborationProof", "PASS_COLLABORATION_WITH_SOLVE_GAP"],
      ["rsi/components/task-cell-evidence-quality.mjs", "classifyTaskCellRoleEvidence", "role-completion-evidence"],
      ["scripts/probe-rsi-mesh-collaboration-proof.mjs", "meshCollaborationAuditRow", "mesh-collaboration-proof"],
    ],
    runtime: "audit:mesh-collaboration-proof",
    runtimeGap: "Same-task collaboration can now be proven structurally. Oracle pass@1 lift remains a separate benchmark-quality requirement.",
  },
  {
    id: "task-cell-mesh-protocol",
    layer: "mesh",
    ownerRequirement: "Task-cell roles publish intent/outcome messages to each other before and after role waves.",
    files: ["rsi/components/task-cell-mesh-protocol.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/task-cell-mesh-protocol.mjs", "planTaskCellMeshMessages", "phase", "outcome"],
      ["rsi/runtime/omega-org.mjs", "CELL-MESH intent", "CELL-MESH outcome", "sendTaskCellMeshMessages"],
    ],
    runtime: "audit:any:cell-mesh-intent,cell-mesh-outcome",
  },
  {
    id: "society-cell-committee",
    layer: "tasking",
    ownerRequirement: "Hard tasks create a multi-role local committee inside the one society, not one isolated worker per task.",
    files: ["rsi/components/society-cell-committee.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/society-cell-committee.mjs", "planSocietyCellCommittee", "BENCH_REQUIRED_PIPELINES", "specialistGap"],
      ["rsi/runtime/omega-org.mjs", "cell-committee-staffed", "CURRENT_CELL_COMMITTEE", "cellGenome"],
    ],
    runtime: "audit:cell-committee-staffed",
    runtimeGap: "Committee staffing is runtime-proven. Solve-quality still depends on role artifact substance and oracle results.",
  },
  {
    id: "task-cell-scheduler",
    layer: "tasking",
    ownerRequirement: "Committee members run in bounded cooperative waves with heavy-benchmark hour-scale budgets.",
    files: ["rsi/components/task-cell-scheduler.mjs", "rsi/components/heavy-runtime-policy.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/task-cell-scheduler.mjs", "planTaskCellExecutionWaves", "HEAVY_RUNTIME_MIN_MS", "concurrency"],
      ["rsi/runtime/omega-org.mjs", "CELL-SCHEDULER wave", "Promise.allSettled"],
    ],
    runtime: "audit:cell-committee-staffed",
    runtimeGap: "Scheduler rows exist through committee audit. Next proof is enough useful role completions before wall/timeout.",
  },
  {
    id: "task-cell-role-evidence",
    layer: "tasking",
    ownerRequirement: "Every role leaves compact evidence and candidate/artifact state for the rest of the cell and the oracle boundary.",
    files: ["rsi/components/task-cell-role-evidence.mjs", "rsi/components/task-cell-evidence-quality.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/task-cell-role-evidence.mjs", "summarizeTaskCellRoleEvidence", "artifact=queued"],
      ["rsi/components/task-cell-evidence-quality.mjs", "classifyTaskCellRoleEvidence", "cell-role-evidence"],
      ["rsi/runtime/omega-org.mjs", "cell-role-evidence", "broadcastRoleFinding"],
    ],
    runtime: "audit:cell-role-evidence",
    runtimeGap: "Role evidence rows exist. Latest quality still includes timeout/finalizer salvage on hard tasks.",
  },
  {
    id: "candidate-artifact-handoff",
    layer: "verification",
    ownerRequirement: "Task cells hand one gradeable artifact/candidate to certification instead of ending with ungraded discussion.",
    files: [
      "rsi/components/task-cell-artifact-policy.mjs",
      "rsi/components/task-cell-certification-policy.mjs",
      "rsi/components/candidate-audit-snapshot.mjs",
      "rsi/runtime/omega-org.mjs",
    ],
    checks: [
      ["rsi/components/task-cell-artifact-policy.mjs", "taskCellArtifactDecision", "artifact"],
      ["rsi/components/task-cell-certification-policy.mjs", "taskCellCertificationDecision", "closeWaves"],
      ["rsi/components/candidate-audit-snapshot.mjs", "buildCandidateAuditSnapshot", "oracle"],
      ["rsi/runtime/omega-org.mjs", "cell-artifact-gate", "candidate-audit-snapshot"],
    ],
    runtime: "audit:any:cell-artifact-gate,candidate-audit-snapshot,cell-certification-handoff",
    runtimeGap: "Artifact handoff is active. Next proof is higher verifiedCandidateQueued quality and official pass@1.",
  },
  {
    id: "candidate-checkpoint-resume",
    layer: "verification",
    ownerRequirement: "Checkpointed candidate work from a drained SWE/TB2 task should resume into readiness/oracle instead of being silently filtered by freshness, retry caps, or task rotation.",
    files: ["rsi/components/candidate-checkpoint-resume.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/candidate-checkpoint-resume.mjs", "CANDIDATE_CHECKPOINT_RESUME_PROTOCOL", "prioritizeCandidateCheckpointResumeQueue", "checkpointResumeOracleFirstDecision"],
      ["rsi/runtime/omega-org.mjs", "readCandidateCheckpointResumeTarget", "candidate-checkpoint-resume-queue", "candidate-checkpoint-resume-oracle-first"],
    ],
    runtime: "audit:any:candidate-checkpoint-resume-target,candidate-checkpoint-resume-queue,candidate-checkpoint-resume-bypass,candidate-checkpoint-resume-oracle-first",
    runtimeGap: "Resume scheduling is now wired. Next proof is a live SWE/TB2 checkpoint restore flowing into candidate-oracle-readiness and oracle-boundary.",
  },
  {
    id: "producer-proof-chain",
    layer: "verification",
    ownerRequirement: "Heavy TB2/SWE candidates should have a visible chain from proof obligation to producer smoke proof to candidate readiness and oracle outcome.",
    files: ["rsi/components/producer-proof-chain.mjs", "rsi/components/producer-proof-obligation.mjs", "rsi/components/producer-smoke-proof.mjs", "rsi/components/candidate-oracle-readiness.mjs", "scripts/probe-rsi-producer-proof-chain.mjs"],
    checks: [
      ["rsi/components/producer-proof-chain.mjs", "PRODUCER_PROOF_CHAIN_PROTOCOL", "buildProducerProofChainProof", "BLOCKED_BY_CANDIDATE_READINESS"],
      ["rsi/components/producer-proof-obligation.mjs", "PRODUCER_PROOF_OBLIGATION_PROTOCOL", "requiredTool", "run_task_smoke"],
      ["rsi/components/producer-smoke-proof.mjs", "PRODUCER_SMOKE_PROOF_PROTOCOL", "buildProducerSmokeCandidate", "tb2Verified"],
      ["rsi/components/candidate-oracle-readiness.mjs", "CANDIDATE_ORACLE_READINESS_PROTOCOL", "selected-candidate-has-producer-execution-proof"],
      ["scripts/probe-rsi-producer-proof-chain.mjs", "producerProofChainAuditRow", "producer-proof-chain-proof"],
    ],
    runtime: "audit:producer-proof-chain-proof",
    runtimeGap: "Producer proof chain is observable. Latest hard TB2 can still fail if the selected candidate is not producer-verified or if the verified candidate fails the oracle.",
  },
  {
    id: "society-genome",
    layer: "genome",
    ownerRequirement: "The society genome tracks roles, organs, tools, topology, trace events, and mutation candidates.",
    files: ["rsi/components/society-genome.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/society-genome.mjs", "buildSocietyGenome", "societyTraceEvent", "tool.forge"],
      ["rsi/runtime/omega-org.mjs", "emitSocietyGenomeRuntimeAudit", "society-genome", "society-genome-credit"],
    ],
    runtime: "audit:any:society-genome,society-genome-credit",
    runtimeGap: "Genome trace rows exist. Recent genome adaptation quality still needs better promotion evidence.",
  },
  {
    id: "genome-live-selection",
    layer: "genome",
    ownerRequirement: "A proven genome can alter live tool selection through additive allow/deny gates without corrupting the durable store.",
    files: ["rsi/runtime/omega-org.mjs", "rsi/components/genome-evolution.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "OMEGA_ORG_TOOLSET_ALLOW", "OMEGA_ORG_TOOLSET_DENY", "applyGenomeToLiveSelection"],
      ["rsi/components/genome-evolution.mjs", "allocateReplicas", "recombineGenomes", "pruneRecords"],
    ],
    runtime: "artifact:genome",
    runtimeGap: "Genome state exists. Next proof is a promoted genome producing a measurable TB2/SWE improvement, not only a stored generation.",
  },
  {
    id: "specialist-emergence",
    layer: "tasking",
    ownerRequirement: "New specialist roles can emerge from task needs and persist for later reuse.",
    files: ["rsi/components/specialist-gap-policy.mjs", "rsi/components/spawn-specialist.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/specialist-gap-policy.mjs", "planSpecialistGap", "specialistCoversCapability"],
      ["rsi/components/spawn-specialist.mjs", "spawnSpecialist", "persist"],
      ["rsi/runtime/omega-org.mjs", "cell-specialist-gap", "requestSpecialistTool"],
    ],
    runtime: "audit:cell-specialist-gap",
    runtimeGap: "Specialist gap rows exist. Next proof is specialist reuse improving a later hard task.",
  },
  {
    id: "task-rotation-learning-loop",
    layer: "tasking",
    ownerRequirement: "The society rotates through tasks after attempts instead of getting stuck on one failing task forever.",
    files: ["rsi/components/task-rotation-policy.mjs", "rsi/components/task-attempt-store.mjs", "rsi/runtime/omega-org.mjs"],
    checks: [
      ["rsi/components/task-rotation-policy.mjs", "taskAttemptRotationDecision", "cooldown"],
      ["rsi/components/task-attempt-store.mjs", "TaskAttemptStore", "cooldown"],
      ["rsi/runtime/omega-org.mjs", "task-rotation", "attemptsSpent"],
    ],
    runtime: "audit:task-rotation",
    runtimeGap: "Rotation rows exist. Next proof is breadth across pinned TB2/SWE hard rows with new unique solved tasks.",
  },
  {
    id: "benchmark-ledger-quality",
    layer: "verification",
    ownerRequirement: "The score truth comes from executed ledger rows with pass/fail/skip, not raw candidate counts or memory replay.",
    files: ["rsi/runtime/omega-org.mjs", "rsi/components/honest-scoreboard.mjs"],
    checks: [
      ["rsi/runtime/omega-org.mjs", "appendEarlyPassLedger", "appendMemberWallExitLedger", "post-ledger-exit"],
      ["rsi/components/honest-scoreboard.mjs", "fresh", "pass@1"],
    ],
    runtime: "ledger:any:pass,fail,skip",
    runtimeGap: "Executed ledger exists. Next proof is unique fresh wins on unresolved TB2/SWE tasks.",
  },
];

export function societyRuntimeIntegrationFeatureSpecs() {
  return FEATURE_SPECS.map((spec) => ({
    feature_id: spec.id,
    layer: spec.layer,
    implementation_files: spec.files.join(", "),
    owner_requirement: spec.ownerRequirement,
  }));
}

export function societyRuntimeIntegrationSourceFiles() {
  const files = new Set();
  for (const spec of FEATURE_SPECS) {
    for (const file of spec.files) files.add(file);
    for (const [file] of spec.checks || []) files.add(file);
  }
  return [...files].sort();
}

export { csvEscape };

export function rowsToCsv(rows = [], columns = SOCIETY_RUNTIME_INTEGRATION_QC_COLUMNS) {
  return [
    columns.map(csvEscape).join(","),
    ...rows.map((row) => columns.map((column) => csvEscape(row[column])).join(",")),
  ].join("\n") + "\n";
}

export function parseCsv(text = "") {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const input = String(text || "");
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];
    if (quoted) {
      if (ch === "\"" && next === "\"") {
        cell += "\"";
        i += 1;
      } else if (ch === "\"") quoted = false;
      else cell += ch;
      continue;
    }
    if (ch === "\"") quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((value) => value.length)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") cell += ch;
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some((value) => value.length)) rows.push(row);
  }
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(header.map((h, i) => [h, cells[i] || ""])));
}

export function parseJsonl(text = "") {
  const rows = [];
  for (const line of String(text || "").split(/\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { rows.push(JSON.parse(trimmed)); } catch {}
  }
  return rows;
}

function includesNeedle(text, needle) {
  if (needle instanceof RegExp) return needle.test(text);
  return String(text || "").includes(String(needle));
}

function countBy(rows, keyFn) {
  const counts = new Map();
  for (const row of rows || []) {
    const key = keyFn(row);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function arrayLength(value, key = "") {
  if (Array.isArray(value)) return value.length;
  if (value && key && Array.isArray(value[key])) return value[key].length;
  return 0;
}

function runtimeState({ auditRows = [], ledgerRows = [], contextRows = [], artifacts = {} } = {}) {
  const auditCounts = countBy(auditRows, (row) => row && row.kind);
  const contextCounts = countBy(contextRows, (row) => row && (row.kind || row.type));
  const ledgerCounts = countBy(ledgerRows, (row) => row && (row.oracle || row.status || row.kind));
  const latestAudit = new Map();
  for (const row of auditRows || []) if (row && row.kind) latestAudit.set(row.kind, row);
  const latestContext = new Map();
  for (const row of contextRows || []) {
    const key = row && (row.kind || row.type);
    if (key) latestContext.set(key, row);
  }
  return {
    auditCounts,
    contextCounts,
    ledgerCounts,
    latestAudit,
    latestContext,
    auditRows: auditRows || [],
    artifacts: artifacts || {},
    matrixEvents: artifacts.matrixEvents || [],
  };
}

function artifactCount(name, artifacts = {}) {
  if (name === "verified-tree") return arrayLength(artifacts.verifiedTree, "verified");
  if (name === "failed-tree") return arrayLength(artifacts.failedTree, "verified");
  if (name === "memory-jsonl") return Number(artifacts.memoryJsonlLines) || 0;
  if (name === "brain-sqlite") return Number(artifacts.brainSqliteBytes) || 0;
  if (name === "lineage-ledger") return arrayLength(artifacts.lineageLedger, "nodes");
  if (name === "lineage-dag") return arrayLength(artifacts.lineageDag, "nodes");
  if (name === "mesh") {
    const doc = artifacts.mesh || {};
    const delivered = Number(doc && doc.stats && doc.stats.delivered) || 0;
    return Math.max(arrayLength(doc, "messages"), delivered);
  }
  if (name === "genome") {
    const g = artifacts.genome || {};
    return (Number(g.generation) || 0) + (g && g.bestScores ? Object.keys(g.bestScores).length : 0);
  }
  return 0;
}

function contextLatestEvidence(name, state) {
  const row = state && state.latestContext && state.latestContext.get(name);
  if (!row) return "";
  const bits = [];
  if (row.benchmark) bits.push("bench=" + row.benchmark);
  if (row.task) bits.push("task=" + String(row.task).slice(0, 80));
  if (row.member) bits.push("member=" + String(row.member).slice(0, 40));
  if (name === "runtime_recall" || name === "memory_transfer_filter") {
    for (const key of ["source", "candidates", "sameBenchmark", "filtered", "admitted", "returned"]) {
      if (row[key] !== undefined) bits.push(key + "=" + row[key]);
    }
  } else if (name === "context_assembled") {
    for (const key of ["estTokens", "engaged", "recalled", "evicted"]) {
      if (row[key] !== undefined) bits.push(key + "=" + row[key]);
    }
  } else if (name.startsWith("compact_")) {
    for (const key of ["turn", "messagesAfter", "reason", "failures"]) {
      if (row[key] !== undefined) bits.push(key + "=" + String(row[key]).slice(0, 80));
    }
  } else if (name.startsWith("admission_")) {
    for (const key of ["tool", "rawChars", "admittedChars", "refs", "id"]) {
      if (row[key] !== undefined) bits.push(key + "=" + String(row[key]).slice(0, 80));
    }
  }
  return bits.length ? " latest(" + bits.join(",") + ")" : "";
}

function auditLatestEvidence(name, state) {
  const row = state && state.latestAudit && state.latestAudit.get(name);
  if (!row) return "";
  const bits = [];
  if (row.runtimeSource) bits.push("source=" + String(row.runtimeSource).slice(0, 40));
  if (row.benchmark) bits.push("bench=" + row.benchmark);
  if (row.task) bits.push("task=" + String(row.task).slice(0, 80));
  if (row.team !== undefined) bits.push("team=" + row.team);
  if (name === "mesh-collaboration-proof") {
    for (const key of ["ok", "proofStatus", "rolesPlanned", "rolesWorked", "distinctEvidenceRoles", "intentDelivered", "outcomeDelivered", "candidateCount", "acceptedCount", "oracle"]) {
      if (row[key] !== undefined) bits.push(key + "=" + String(row[key]).slice(0, 80));
    }
  } else if (name === "producer-proof-chain-proof") {
    for (const key of ["proofStatus", "readinessStatus", "readinessAction", "strongSmokeRows", "verifiedOutcomeRows", "hadPriorVerifiedChain", "priorVerifiedTs", "oracle", "oracleSkipped"]) {
      if (row[key] !== undefined) bits.push(key + "=" + String(row[key]).slice(0, 80));
    }
  } else if (name === "tool-use-pressure") {
    for (const key of ["active", "severity", "passRows", "failRows", "forgedRows", "forgedPassRows", "usefulTools", "repairCandidates"]) {
      if (row[key] !== undefined) bits.push(key + "=" + String(row[key]).slice(0, 80));
    }
  } else if (name === "tool-forge-preflight") {
    for (const key of ["active", "event", "requiredTool", "toolName", "denialCount", "maxDenials"]) {
      if (row[key] !== undefined) bits.push(key + "=" + String(row[key]).slice(0, 80));
    }
  } else {
    for (const key of ["delivered", "candidates", "roles", "worked", "reason"]) {
      const value = row[key];
      if (value === undefined) continue;
      bits.push(key + "=" + (Array.isArray(value) ? value.length : String(value).slice(0, 80)));
    }
  }
  return bits.length ? " latest(" + bits.join(",") + ")" : "";
}

function matrixEventLatestEvidence(name, state) {
  const rows = (state && state.matrixEvents || []).filter((row) => row && row.kind === name);
  const row = rows[rows.length - 1];
  if (!row) return "";
  const bits = [];
  if (row.protocol) bits.push("protocol=" + String(row.protocol).slice(0, 80));
  if (row.changed !== undefined) bits.push("changed=" + row.changed);
  if (row.count !== undefined) bits.push("count=" + row.count);
  if (row.rateByBenchmark && typeof row.rateByBenchmark === "object") {
    bits.push("rates=" + Object.entries(row.rateByBenchmark).slice(0, 6).map(([k, v]) => k + ":" + v).join("|"));
  }
  if (Array.isArray(row.top)) {
    bits.push("top=" + row.top.slice(0, 3).map((g) => String(g && (g.benchmark || g.id || "?")) + ":" + String(g && g.priority || "")).join("|"));
  }
  return bits.length ? " latest(" + bits.join(",") + ")" : "";
}

function runtimeProof(kind, state) {
  if (!kind) return { active: false, evidence: "", withGap: true };
  const raw = String(kind);
  const idx = raw.indexOf(":");
  const op = idx >= 0 ? raw.slice(0, idx) : raw;
  const rest = idx >= 0 ? raw.slice(idx + 1) : "";
  if (op === "audit") {
    if (rest.startsWith("any:")) {
      const names = rest.slice(4).split(",").filter(Boolean);
      const hit = names.filter((name) => (state.auditCounts.get(name) || 0) > 0);
      return { active: hit.length > 0, evidence: hit.length ? "audit rows " + hit.map((name) => name + "=" + state.auditCounts.get(name)).join("|") : "missing audit rows " + names.join("|"), withGap: true };
    }
    const n = state.auditCounts.get(rest) || 0;
    return { active: n > 0, evidence: n ? "audit " + rest + " rows=" + n + auditLatestEvidence(rest, state) : "missing audit " + rest, withGap: true };
  }
  if (op === "audit-content") {
    const needle = rest.trim();
    const n = needle
      ? (state.auditRows || []).filter((row) => JSON.stringify(row || {}).includes(needle)).length
      : 0;
    return {
      active: n > 0,
      evidence: n ? "audit content contains " + needle + " rows=" + n : "missing audit content " + needle,
      withGap: true,
    };
  }
  if (op === "context") {
    if (rest.startsWith("any:")) {
      const names = rest.slice(4).split(",").filter(Boolean);
      const hit = names.filter((name) => (state.contextCounts.get(name) || 0) > 0);
      return { active: hit.length > 0, evidence: hit.length ? "context rows " + hit.map((name) => name + "=" + state.contextCounts.get(name) + contextLatestEvidence(name, state)).join("|") : "missing context rows " + names.join("|"), withGap: false };
    }
    const n = state.contextCounts.get(rest) || 0;
    return { active: n > 0, evidence: n ? "context " + rest + " rows=" + n + contextLatestEvidence(rest, state) : "missing context " + rest, withGap: false };
  }
  if (op === "ledger") {
    const names = rest.startsWith("any:") ? rest.slice(4).split(",").filter(Boolean) : rest.split(",").filter(Boolean);
    const hit = names.filter((name) => (state.ledgerCounts.get(name) || 0) > 0);
    return { active: hit.length > 0, evidence: hit.length ? "ledger rows " + hit.map((name) => name + "=" + state.ledgerCounts.get(name)).join("|") : "missing ledger rows " + names.join("|"), withGap: true };
  }
  if (op === "matrix-event") {
    const counts = countBy(state.matrixEvents || [], (row) => row && row.kind);
    const names = rest.startsWith("any:") ? rest.slice(4).split(",").filter(Boolean) : rest.split(",").filter(Boolean);
    const hit = names.filter((name) => (counts.get(name) || 0) > 0);
    return { active: hit.length > 0, evidence: hit.length ? "matrix events " + hit.map((name) => name + "=" + counts.get(name) + matrixEventLatestEvidence(name, state)).join("|") : "missing matrix event " + names.join("|"), withGap: true };
  }
  if (op === "artifact") {
    const n = artifactCount(rest, state.artifacts);
    return { active: n > 0, evidence: n ? "artifact " + rest + " count=" + n : "missing/empty artifact " + rest, withGap: true };
  }
  return { active: false, evidence: "unknown runtime proof kind: " + kind, withGap: true };
}

function sourceCheckEvidence(sources, spec) {
  const missing = [];
  const present = [];
  for (const [file, ...needles] of spec.checks || []) {
    const text = String(sources[file] || "");
    if (!text) {
      missing.push(file + ":missing source");
      continue;
    }
    const absent = needles.filter((needle) => !includesNeedle(text, needle));
    if (absent.length) missing.push(file + ":missing " + absent.map(String).join("|"));
    else present.push(file + ":" + needles.length + " markers");
  }
  return { ok: missing.length === 0, present, missing };
}

function proofStatus({ sourceOk, runtime }) {
  if (!sourceOk) return "FAIL_MISSING_WIRING";
  if (runtime && runtime.active) return runtime.withGap ? "PASS_RUNTIME_WITH_GAP" : "PASS_RUNTIME";
  return "PASS_COMPONENT_WITH_RUNTIME_GAP";
}

export function buildSocietyRuntimeIntegrationQcRows({
  sources = {},
  auditRows = [],
  ledgerRows = [],
  contextRows = [],
  artifacts = {},
} = {}) {
  const state = runtimeState({ auditRows, ledgerRows, contextRows, artifacts });
  return FEATURE_SPECS.map((spec) => {
    const source = sourceCheckEvidence(sources, spec);
    const runtime = runtimeProof(spec.runtime, state);
    const status = proofStatus({ sourceOk: source.ok, runtime });
    const gap = !source.ok
      ? "Missing wiring markers: " + source.missing.join("; ")
      : runtime.active
        ? (spec.runtimeGap || "Runtime wiring is active. Behavioral lift still requires fresh benchmark evidence.")
        : "Runtime proof pending for this feature.";
    return {
      feature_id: spec.id,
      layer: spec.layer,
      owner_requirement: spec.ownerRequirement,
      implementation_files: spec.files.join(", "),
      wiring_status: source.ok ? "PASS" : "FAIL",
      runtime_status: runtime.active ? "RUNTIME_ACTIVE" : "NO_RUNTIME_SIGNAL",
      proof_status: status,
      evidence: [
        "source=" + (source.ok ? source.present.join("; ") : source.missing.join("; ")),
        runtime.evidence ? "runtime=" + runtime.evidence : "",
      ].filter(Boolean).join(" | "),
      gap_or_next_probe: gap,
    };
  });
}

export function societyRuntimeIntegrationQcSummary(rows = []) {
  const total = rows.length;
  const wiringPass = rows.filter((row) => row.wiring_status === "PASS").length;
  const runtimeActive = rows.filter((row) => row.runtime_status === "RUNTIME_ACTIVE").length;
  const runtimeWithGap = rows.filter((row) => row.proof_status === "PASS_RUNTIME_WITH_GAP").length;
  const runtimeProven = rows.filter((row) => row.proof_status === "PASS_RUNTIME").length;
  const componentWithGap = rows.filter((row) => row.proof_status === "PASS_COMPONENT_WITH_RUNTIME_GAP").length;
  const failures = rows.filter((row) => row.wiring_status !== "PASS" || /^FAIL/.test(row.proof_status || "")).map((row) => row.feature_id);
  const runtimeGaps = rows.filter((row) => row.runtime_status !== "RUNTIME_ACTIVE").map((row) => row.feature_id);
  return { total, wiringPass, runtimeActive, runtimeWithGap, runtimeProven, componentWithGap, failures, runtimeGaps };
}

function syntheticSources() {
  const sources = {};
  for (const spec of FEATURE_SPECS) {
    for (const [file, ...needles] of spec.checks || []) {
      sources[file] = [sources[file] || "", ...needles.map(String)].join("\n");
    }
  }
  return sources;
}

export function runSocietyRuntimeIntegrationQcSelftest() {
  const rows = buildSocietyRuntimeIntegrationQcRows({
    sources: syntheticSources(),
    auditRows: [
	      { kind: "omega-design-context" },
	      { kind: "tool-use-pressure", benchmark: "tb2", task: "hard", active: true, severity: "high", passRows: 4, failRows: 2, forgedRows: 0, forgedPassRows: 0, usefulTools: 0, repairCandidates: 0 },
	      { kind: "tool-forge-preflight", benchmark: "tb2", task: "hard", active: true, event: "required", requiredTool: "search_tools", denialCount: 0, maxDenials: 3 },
	      { kind: "pressure-policy", benchmark: "tb2", task: "hard", policy: { regimeSwitch: "challenge-broaden" } },
	      { kind: "evolution-drives", benchmark: "tb2", task: "hard", selectedDrive: "anti-thrash", routeChange: true },
	      { kind: "survival-pressure-selection", benchmark: "tb2", task: "hard", survivorCount: 7, culledCount: 1, offspringCount: 1 },
	      { kind: "imagination-conjectures", benchmark: "tb2", task: "hard", active: true, conjectureCount: 4 },
	      { kind: "lineage-memory" },
      { kind: "lineage-member-dispatch" },
      { kind: "mesh-collaboration-proof", benchmark: "tb2", task: "hard", ok: true, proofStatus: "PASS_COLLABORATION_WITH_SOLVE_GAP", rolesPlanned: 8, rolesWorked: 8, distinctEvidenceRoles: 8, intentDelivered: 56, outcomeDelivered: 8, candidateCount: 1, oracle: "fail" },
      { kind: "cell-mesh-intent" },
      { kind: "cell-mesh-outcome" },
      { kind: "cell-committee-staffed" },
      { kind: "cell-role-evidence" },
      { kind: "candidate-audit-snapshot" },
      { kind: "society-genome" },
      { kind: "cell-specialist-gap" },
      { kind: "task-rotation" },
      { kind: "cell-role-evidence", content: "used omega_subgoal to push and close a proof subtask" },
      { kind: "producer-proof-chain-proof", benchmark: "tb2", task: "hard", proofStatus: "BLOCKED_BY_CANDIDATE_READINESS", readinessStatus: "unverified-heavy-artifact", readinessAction: "block", strongSmokeRows: 0, verifiedOutcomeRows: 0, hadPriorVerifiedChain: true, oracle: "skip", oracleSkipped: true },
    ],
    ledgerRows: [{ oracle: "pass" }, { oracle: "fail" }],
    contextRows: [
      { kind: "context_assembled" },
      { kind: "runtime_recall" },
      { kind: "memory_transfer_filter" },
      { kind: "admission_pointer" },
      { kind: "compact_adopted" },
      { kind: "goal_stack" },
    ],
    artifacts: {
      verifiedTree: { verified: [{}] },
      failedTree: { verified: [{}] },
      memoryJsonlLines: 2,
      brainSqliteBytes: 100,
      mesh: { stats: { delivered: 4 }, messages: [{}] },
      genome: { generation: 2, bestScores: { tb2: 1 } },
      lineageLedger: { nodes: [{}, {}] },
      lineageDag: { nodes: [{}, {}] },
      matrixEvents: [{ kind: "goal-repriorize", protocol: "omega-dynamic-priority/v0", changed: true, count: 3, rateByBenchmark: { tb2: 0.1, swe: 0.02 }, top: [{ benchmark: "swe", priority: 270000 }] }],
    },
  });
  const summary = societyRuntimeIntegrationQcSummary(rows);
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass += 1;
    else {
      fail += 1;
      console.error("[society-runtime-integration-qc-selftest] FAIL " + name);
    }
  };
  ok("all feature rows emitted", rows.length === FEATURE_SPECS.length);
  ok("all source wiring passes", summary.wiringPass === rows.length);
  ok("most runtime rows active", summary.runtimeActive >= rows.length - 1);
  ok("csv round trips", parseCsv(rowsToCsv(rows)).length === rows.length);
  console.log("[society-runtime-integration-qc-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runSocietyRuntimeIntegrationQcSelftest() ? 0 : 1;
}
