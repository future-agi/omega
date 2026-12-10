// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════
// @omega/rsi — public API for the RSI (recursive self-improvement) module.
//
// The owner's RSI model: each agent / genome is its own BRANCH OF CODE that replicates by proof; tool-forging and
// memory are SHARED across the population; an in-society EXECUTED verifier replaces a held-out oracle; everything is
// composed from small, pure, research-grounded, individually-tested COMPONENTS (no monoliths, no hardcoding).
//
// This file re-exports every component so callers can `import { ... } from "<...>/rsi/index.mjs"`. Each component is
// also runnable standalone (`node rsi/components/<name>.mjs --selftest`). See README.md for the architecture and
// CODING_GUIDELINES.md for the standards every component obeys.
//
// Note: `export *` silently drops any name two components share (e.g. internal `tokenize` helpers) — import the
// specific component module directly if you need a helper that collides.
// ════════════════════════════════════════════════════════════════════════════════════════════════════════════════

// ── Evolution / population (genome = a branch of code) ──
export * from "./components/genome-evolution.mjs";      // population genetics: replication, recombination, prune, D1/D2 gates
export * from "./components/population.mjs";             // diverse multi-variant population: plan / replicate / restage
export * from "./components/population-selection.mjs";   // parent/child selection and promotion evidence guards
export * from "./components/fitness-attribution.mjs";   // A9: credit executed wins to the genome that produced them
export * from "./components/honest-scoreboard.mjs";     // fresh pass@1/oracle-proven score accounting
export * from "./components/matrix-evolution.mjs";      // the RSI loop decisions: A4 promote / A5 recombine / A6 schedule / A8 generation / A11 stop
export * from "./components/controlled-utility-evolution.mjs"; // RQGM-style evaluator epochs, anchor promotion, selective utility erasure
export * from "./components/champion-candidate.mjs";    // champion/candidate paired-result bookkeeping
export * from "./components/lineage-memory.mjs";        // A10: per-lineage memory (each genome's brain grows on its branch; tools shared)
export * from "./components/certification-policy.mjs";  // matrix-v2 reality-check cadence: society pass -> execution certify -> ledger
export * from "./components/arc-candidate-escrow.mjs";   // ARC run_python solver escrow until the execution oracle grades it
export * from "./components/arc-deterministic-candidates.mjs"; // pure ARC deterministic rule bank before society spend
export * from "./components/arc-candidate-quality.mjs";  // execution-backed ARC train-pass readiness checks
export * from "./components/arc-train-feedback.mjs";     // reusable ARC train-failure correction feedback
export * from "./components/task-freshness.mjs";         // guard stale async workers from mutating the wrong task
export * from "./components/runtime-timebox.mjs";         // bounded async/member execution primitives shared by org runners
export * from "./components/heavy-runtime-policy.mjs";    // shared hour-scale floors for TB2/SWE runtime walls and turn budgets
export * from "./components/source-canary-policy.mjs";    // source-promotion canary budgets; heavy benches get real execution windows
export * from "./components/canary-ledger-monitor.mjs";   // stop canary lanes once real ledger sample rows exist
export * from "./components/fleet-topology.mjs";        // separate OS society topology from logical Matrix lineage slots
export * from "./components/global-worker-lineage.mjs"; // map global society workers to lineage slots
export * from "./components/lineage-society.mjs";       // bind one society's members to multiple branch/genome lineages
export * from "./components/lineage-execution.mjs";     // dispatch one member turn through that member's branch/worktree organ ABI
export * from "./components/lineage-ledger.mjs";        // append-only lineage ledger and branch succession memory
export * from "./components/role-emergence.mjs";        // grow the society roster from execution-gated specialist roles
export * from "./components/spawn-specialist.mjs";      // admit specialist characters from task/evidence gaps
export * from "./components/specialist-gap-policy.mjs"; // deterministic task-need trigger for active specialist emergence
export * from "./components/society-cell-genome.mjs";   // wild task-cell DNA: evidence-gated variants, merge, promotion
export * from "./components/society-cell-committee.mjs"; // task-cell committee planner: dynamic teams inside one society
export * from "./components/cell-staffing-policy.mjs";  // committee execution policy: heavy tasks staff verifier/reviewer roles
export * from "./components/task-cell-scheduler.mjs";   // bounded cooperative role waves inside each task cell
export * from "./components/task-cell-mesh-protocol.mjs"; // deterministic task-cell role intent/outcome traffic over shared mesh
export * from "./components/task-cell-role-evidence.mjs"; // compact nonempty role outcome evidence for mesh/audit
export * from "./components/task-cell-evidence-quality.mjs"; // classify real role completion vs timeout fallback evidence
export * from "./components/mesh-collaboration-proof.mjs"; // structured same-task mesh collaboration proof
export * from "./components/candidate-audit-snapshot.mjs"; // bounded oracle-boundary candidate artifact proof
export * from "./components/candidate-submission-quality.mjs"; // oracle-free pass@1 candidate artifact ranking
export * from "./components/candidate-patch-nonvacuity.mjs"; // reject comment-only/dummy SWE benchmark patches
export * from "./components/tb2-work-container-quality.mjs"; // oracle-free semantic guard for TB2 work-container proofs
export * from "./components/candidate-artifact-repair.mjs"; // oracle-free pre-certification synthesis of committee artifacts
export * from "./components/candidate-postprocess-policy.mjs"; // defer early postprocess until task-cell committee integration
export * from "./components/candidate-oracle-readiness.mjs"; // pre-oracle quality signal for verified vs timeout-derived artifacts
export * from "./components/candidate-checkpoint-resume.mjs"; // checkpointed candidate scheduling/resume policy
export * from "./components/oracle-boundary.mjs"; // bounded audited readiness-to-execution-oracle handoff
export * from "./components/post-oracle-repair-plan.mjs"; // execution-oracle fail -> same-task repair contract
export * from "./components/post-oracle-repair-progress.mjs"; // bounded repair progress and stop decisions
export * from "./components/producer-proof-obligation.mjs"; // reroute heavy unverified candidates to a proof-capable role
export * from "./components/producer-proof-delegate-discipline.mjs"; // force proof delegates to call the required producer-proof tool
export * from "./components/swe-producer-proof-demotion.mjs"; // demote SWE patches proven non-applicable by producer proof
export * from "./components/swe-tool-backed-repair.mjs"; // repair SWE patches through repo tools instead of freeform hunks
export * from "./components/swe-task-runtime-context.mjs"; // bind SWE tools to current task and rehydrate hidden runtime fields
export * from "./components/swe-tool-backed-artifact.mjs"; // finalize SWE patches through repo tools instead of freeform hunks
export * from "./components/producer-smoke-proof.mjs"; // producer-side public smoke proof before external oracle
export * from "./components/producer-proof-chain.mjs"; // structured proof chain from producer obligation to readiness/oracle
export * from "./components/artifact-progress-guard.mjs"; // stop inspection-only loops before they consume heavy task walls
export * from "./components/society-workboard.mjs";     // same-society cooperative multi-task ecology
export * from "./components/task-cell-capacity.mjs";    // active-task x inner-cell capacity accounting for one society
export * from "./components/task-batch-tree.mjs";        // n-task batch DAG: task cells -> per-cell pass@1 certification
export * from "./components/elastic-task-tree.mjs";      // adaptive tree expansion/collapse around task cells
export * from "./components/task-rotation-policy.mjs";   // bounded task-cell attempt -> rotate -> revisit policy
export * from "./components/benchmark-selection.mjs";    // explicit selected-benchmark queue filter for global society
export * from "./components/benchmark-fair-queue.mjs";    // selected-benchmark fairness after freshness/memory queue classification
export * from "./components/task-cell-context.mjs";       // per-branch state contract for elastic task-cell execution
export * from "./components/task-cell-certification-policy.mjs"; // per-cell certification fail-closed policy
export * from "./components/task-cell-artifact-policy.mjs"; // ensure completed committees leave gradeable artifacts or oracle-visible failures
export * from "./components/task-attempt-store.mjs";      // persistent activations/verdicts/cooldowns for task rotation
export * from "./components/task-profile.mjs";            // benchmark/product prompt profile and artifact contract normalization
export * from "./components/organ-catalog.mjs";          // explicit reusable inventory of organs Matrix can credit/mutate/protect
export * from "./components/component-wiring-qc.mjs";    // joined CSV proof of file/export/coverage/runtime activation
export * from "./components/society-runtime-integration-qc.mjs"; // feature-level proof for memory/genome/mesh/task-cell runtime integration
export * from "./components/all-components-qc.mjs";      // consolidated proof matrix across organs/runtime/tools/bench probes
export * from "./components/society-genome.mjs";         // full Matrix genome: roles + organs + tools + topology + evidence/mutation graph
export * from "./components/society-mutation-queue.mjs"; // queued society-genome mutations -> Matrix source-change goals
export * from "./components/society-mutation-actuator.mjs"; // queued mutation -> child lineage paired-eval gate
export * from "./components/society-mutation-evaluator.mjs"; // execute parent/child runners and score paired eval
export * from "./components/autonomy-trace-observer.mjs"; // trace/log observer: system rows -> Matrix feedback issues
export * from "./components/organ-activation-proof.mjs"; // concrete runtime activation proof for catalog organs
export * from "./components/matrix-autopilot.mjs";      // Matrix autopilot route decisions
export * from "./components/autopilot-promotion-policy.mjs"; // promotion dwell and autonomous eligibility policy
export * from "./components/matrix-mission-policy.mjs"; // mission/task source-improvement policy
export * from "./components/matrix-goal-state.mjs";     // Matrix goal state transitions
export * from "./components/matrix-escalation-state.mjs"; // Matrix escalation state machine
export * from "./components/matrix-question-autoresponder.mjs"; // bounded autoresponses for repeated Matrix questions
export * from "./components/matrix-feedback-loop.mjs"; // feedback issue -> Matrix mission source-improvement goal
export * from "./components/society-improvement-organ.mjs"; // society-owned issue classifier and improvement planner
export * from "./components/governance-organ-proof.mjs"; // no-spend runtime proof rows for governance/self-modification organs
export * from "./components/dynamic-priority.mjs";      // priority scoring for queued Matrix/governance work
export * from "./components/fleet-pulse.mjs";           // fleet heartbeat and pressure summary component
export * from "./components/infra-watchdog.mjs";        // reusable infra-health decision component
export * from "./components/sync-file-lock.mjs";        // owner-verified cross-process state lock

// ── Verification (execution-grounded, replaces the oracle) ──
export * from "./components/verifier-fabric.mjs";       // per-step node verdicts + poka-yoke proof guard + andon + traveler
export * from "./components/decompose-tree.mjs";         // verifiable-node decomposition plus deterministic benchmark fallbacks
export * from "./components/verify-by-execution.mjs";    // external execution firewall around benchmark truth
export * from "./components/acceptance-gate.mjs";        // cheap necessary-condition gate before expensive oracle checks
export * from "./components/independent-verify.mjs";     // decorrelated verifier panel and independence guards
export * from "./components/adversarial-refutation.mjs"; // red-team counterexample and refutation handoff
export * from "./components/triangulate.mjs";            // combine independent execution/review/refutation evidence
export * from "./components/hard-probe-runtime-plan.mjs"; // bounded hard-probe runtime budgets

// ── Memory (human-brain-modeled) ──
export * from "./components/brain-memory.mjs";           // layered working/episodic/semantic/procedural + spreading activation
export * from "./components/context-pruning.mjs";        // context-rot → minimal high-value working set
export * from "./components/member-context-manager.mjs"; // dynamic per-member context assembly and review
export * from "./components/memory-transfer-filter.mjs"; // generic lesson transfer without exact-answer leakage
export * from "./components/runtime-recall-bridge.mjs";  // live runtime bridge from memory recall into member context
export * from "./components/omega-design-context.mjs";   // architecture/transcript constitution block for member system instructions

// ── Forge / tools ──
export * from "./runtime/basic-tools.mjs";               // universal lean host/web/file/browser tool substrate
export * from "./components/python-runtime.mjs";         // bounded host Python resolution and prelude helpers
export * from "./components/file-editor.mjs";            // anchored edit/undo helpers used by basic tools and source edits
export * from "./components/tool-lifecycle.mjs";         // forge admission, reliability, repair-over-time, dynamic load/unload
export * from "./components/tool-forge-exposure-policy.mjs"; // heavy-benchmark forge/improve/searchable-tool exposure policy
export * from "./components/tool-context-suitability.mjs"; // benchmark-context suitability for archived/forged tools
export * from "./components/tool-use-pressure.mjs";      // evidence-driven prompt pressure to search/use/forge/repair tools
export * from "./components/tool-forge-preflight.mjs";   // require pressured tool lanes to search/reuse/forge before direct loops
export * from "./components/tool-compounding.mjs";       // tool reuse/compounding gates
export * from "./components/tool-forge-integration-qc.mjs"; // feature-level proof that forge/search/health/compounding are wired
export * from "./components/tool-forge-runtime-witness.mjs"; // runtime audit rows for sandbox, genome filtering, lifecycle repair, feedback routing
export * from "./components/organ-forge.mjs";            // canary-gated organ synthesis and novelty firewall
export * from "./components/tb2-oom-policy.mjs";         // TB2 OOM retry/cleanup policy
export * from "./components/tb2-artifact-paths.mjs";     // safe TB2 artifact path boundary
export * from "./components/tb2-verifier-process-hygiene.mjs"; // verifier process cleanup/isolation evidence
export * from "./components/proof-csv.mjs";              // structured proof-matrix CSV helpers

// ── Evolution drives (real control, not prompt injection) ──
export * from "./components/evolution-drives.mjs";       // survival pressure / curiosity / imagination / anti-thrash
export * from "./components/imagination-runtime.mjs";    // live conjecture prompt/audit adapter for imagination drive
export * from "./components/reasoning-frontier.mjs";      // learned reasoning frontier: self-questions + falsifiable checks
export * from "./components/delegate-discipline.mjs";     // benchmark-neutral role contract: reasoning leaves a gradeable artifact
export * from "./components/delegate-soft-finalize.mjs";  // reserve synthesis time before delegate hard-wall fallback
export * from "./components/artifact-finalizer.mjs";      // salvage final gradeable artifacts from stalled role work
export * from "./components/triangulation-runtime-policy.mjs"; // bound advisory triangulation separately from execution oracle
export * from "./components/pressure-policy.mjs";         // convert pressure signals into control countermeasures
export * from "./components/self-heal.mjs";        // self-maintenance self-heal orchestrator (witness→repair→prune→forge)
export * from "./components/self-witness.mjs";            // read-only health witness for stores/ledgers/counters
export * from "./components/safe-modify.mjs";             // guarded atomic modification with rollback semantics
export * from "./components/repair-organ.mjs";            // scoped repair of one broken organ behind verification
export * from "./components/prune-organ.mjs";             // no-regression pruning of dead or harmful organs
export * from "./components/runtime-paths.mjs";           // canonical runtime path resolution
export * from "./components/source-contract-registry.mjs"; // source edit contracts
export * from "./components/source-diff-builder.mjs";      // anchored source diff construction
export * from "./components/source-edit-contract-context.mjs"; // source edit contract rendering
export * from "./components/source-edit-patterns.mjs";     // reusable source repair pattern memory
export * from "./components/source-nonvacuity.mjs";        // reject behaviorally empty source changes
export * from "./components/source-side-effect-policy.mjs"; // reject import-time side effects in source changes
export * from "./components/source-quality-policy.mjs";    // reject source proposals whose verification is only gate/self-certification
export * from "./components/source-patch-preflight.mjs";   // source patch preflight checks
export * from "./components/source-path-firewall.mjs";     // source path firewall
export * from "./components/source-regression-fallback.mjs"; // source regression fallback
export * from "./components/source-rejection-repair-planner.mjs"; // scoped repairs for rejected source patches
export * from "./components/promotion-ladder.mjs";         // promotion stage ladder
export * from "./components/promotion-observer.mjs";       // promotion observation and summaries
