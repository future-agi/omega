// organ-catalog - executable organ inventory for the Matrix society genome.
//
// The runtime can import many organs, but RSI can only credit, mutate, or protect
// organs that are visible in the genome graph. Keep this catalog separate from
// omega-org.mjs so the runner stays thin and the body plan remains reusable.

import { fileURLToPath } from "node:url";
import { isHardDeniedSourceFile } from "./source-path-firewall.mjs";

export const ORGAN_CATALOG_PROTOCOL = "omega-organ-catalog/v0";

// mutable/protected must agree with the source-path firewall: an organ whose file the firewall hard-denies is
// operator-only, so it is `mutable: false, protected: true` here. The genome prompt and the design context show this
// flag to members; until 2026-10-22 (C3) thirteen hard-denied organs were marked mutable, which pointed self-edits at
// files every proposal stage refuses. organComponentPath() maps a component to the path the firewall checks.
export function organComponentPath(component = "") {
  const c = String(component || "").trim();
  return c.startsWith("runtime/") ? "rsi/" + c : "rsi/components/" + c;
}

export const BASE_SOCIETY_ORGAN_CATALOG = [
  { id: "role-emergence", layer: "society", component: "role-emergence.mjs", mutable: true, evidence: "oracle-verdict", purpose: "select and grow task-shaped roles" },
  { id: "spawn-specialist", layer: "society", component: "spawn-specialist.mjs", mutable: true, evidence: "execution-test", purpose: "admit new specialist characters only through checked task need" },
  { id: "specialist-gap-policy", layer: "society", component: "specialist-gap-policy.mjs", mutable: true, evidence: "witness-audit", purpose: "detect uncovered task capability gaps and trigger active specialist emergence" },
  { id: "lineage-society", layer: "lineage", component: "lineage-society.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "bind one society to many genome lineages" },
  { id: "lineage-execution", layer: "lineage", component: "lineage-execution.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "dispatch member turns through their branch/worktree ABI" },
  { id: "lineage-ledger", layer: "lineage", component: "lineage-ledger.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "hash-chain lineage memory and succession credit" },
  { id: "lineage-memory", layer: "memory", component: "lineage-memory.mjs", mutable: true, evidence: "oracle-verdict", purpose: "lineage-scoped memory with inherited read-through" },

  { id: "society-workboard", layer: "task-ecology", component: "society-workboard.mjs", mutable: true, evidence: "oracle-verdict", purpose: "show multiple task cells to one society" },
  { id: "task-batch-tree", layer: "task-ecology", component: "task-batch-tree.mjs", mutable: true, evidence: "oracle-verdict", purpose: "n-task DAG with pass@1 cell policy" },
  { id: "elastic-task-tree", layer: "task-ecology", component: "elastic-task-tree.mjs", mutable: true, evidence: "oracle-verdict", purpose: "expand and collapse task subtrees around hard cells" },
  { id: "benchmark-selection", layer: "task-ecology", component: "benchmark-selection.mjs", mutable: true, evidence: "witness-audit", purpose: "filter selected benchmark queues without reviving old per-benchmark runners" },
  { id: "benchmark-fair-queue", layer: "task-ecology", component: "benchmark-fair-queue.mjs", mutable: true, evidence: "oracle-verdict", purpose: "rotate selected benchmarks and tasks without starvation" },
  { id: "task-profile", layer: "task-ecology", component: "task-profile.mjs", mutable: true, evidence: "execution-test", purpose: "normalize benchmark/product prompts into task profiles" },
  { id: "task-freshness", layer: "task-ecology", component: "task-freshness.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "prevent stale async workers from mutating a later task" },
  { id: "task-rotation-policy", layer: "task-ecology", component: "task-rotation-policy.mjs", mutable: true, evidence: "oracle-verdict", purpose: "rotate hard tasks after bounded attempts while preserving revisit evidence" },
  { id: "task-attempt-store", layer: "task-ecology", component: "task-attempt-store.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "persist task activations, verdicts, cooldowns, and crash-loop deferrals" },
  { id: "task-cell-capacity", layer: "task-ecology", component: "task-cell-capacity.mjs", mutable: true, evidence: "witness-audit", purpose: "allocate inner cells per active task" },
  { id: "task-cell-context", layer: "task-ecology", component: "task-cell-context.mjs", mutable: true, evidence: "witness-audit", purpose: "declare cell-local candidates/oracles/committee state and shared memory/tools/mesh" },
  { id: "society-cell-committee", layer: "task-ecology", component: "society-cell-committee.mjs", mutable: true, evidence: "oracle-verdict", purpose: "plan task-shaped role committees inside one society" },
  { id: "cell-staffing-policy", layer: "task-ecology", component: "cell-staffing-policy.mjs", mutable: true, evidence: "oracle-verdict", purpose: "decide when heavy committees have staffed enough roles before certification" },
  { id: "task-cell-scheduler", layer: "task-ecology", component: "task-cell-scheduler.mjs", mutable: true, evidence: "witness-audit", purpose: "run bounded same-task role waves instead of one monopolizing member" },
  { id: "task-cell-mesh-protocol", layer: "task-ecology", component: "task-cell-mesh-protocol.mjs", mutable: true, evidence: "witness-audit", purpose: "publish role intent/outcome facts through the shared task-cell mesh" },
  { id: "task-cell-role-evidence", layer: "task-ecology", component: "task-cell-role-evidence.mjs", mutable: true, evidence: "execution-test", purpose: "turn role success/error outcomes into nonempty shareable evidence" },
  { id: "task-cell-artifact-policy", layer: "artifact-contract", component: "task-cell-artifact-policy.mjs", mutable: true, evidence: "oracle-verdict", purpose: "force completed committees to yield a gradeable artifact or oracle-visible failure" },

  { id: "decompose-tree", layer: "reasoning", component: "decompose-tree.mjs", mutable: true, evidence: "execution-test", purpose: "split work into verifiable nodes" },
  { id: "reasoning-frontier", layer: "reasoning", component: "reasoning-frontier.mjs", mutable: true, evidence: "execution-test", purpose: "turn curiosity into falsifiable checks" },
  { id: "delegate-discipline", layer: "artifact-contract", component: "delegate-discipline.mjs", mutable: true, evidence: "execution-test", purpose: "force role turns to leave gradeable artifacts" },
  { id: "delegate-soft-finalize", layer: "artifact-contract", component: "delegate-soft-finalize.mjs", mutable: true, evidence: "witness-audit", purpose: "reserve synthesis time before delegate hard-wall fallback" },
  { id: "artifact-finalizer", layer: "artifact-contract", component: "artifact-finalizer.mjs", mutable: true, evidence: "execution-test", purpose: "salvage a benchmark-neutral final artifact when a role stalls" },
  { id: "candidate-artifact-repair", layer: "artifact-contract", component: "candidate-artifact-repair.mjs", mutable: true, evidence: "witness-audit", purpose: "synthesize multiple committee drafts into one oracle-free pass@1 submission before certification" },
  { id: "candidate-patch-nonvacuity", layer: "artifact-contract", component: "candidate-patch-nonvacuity.mjs", mutable: true, evidence: "execution-test", purpose: "reject SWE benchmark patches that are comment-only, docstring-only, dummy, or behaviorally empty" },
  { id: "candidate-oracle-readiness", layer: "artifact-contract", component: "candidate-oracle-readiness.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "classify the committed pass@1 candidate before oracle as verified, unverified, timeout-derived, or repair-derived" },
  { id: "tb2-work-container-quality", layer: "artifact-contract", component: "tb2-work-container-quality.mjs", mutable: true, evidence: "witness-audit", purpose: "reject shallow TB2 work-container proofs that only show analysis/output files without a material deliverable update" },
  { id: "post-oracle-repair-plan", layer: "artifact-contract", component: "post-oracle-repair-plan.mjs", mutable: true, evidence: "witness-audit", purpose: "turn execution-oracle failures into same-task repair contracts for the next task cell" },
  { id: "producer-proof-obligation", layer: "artifact-contract", component: "producer-proof-obligation.mjs", mutable: true, evidence: "witness-audit", purpose: "reroute heavy task committees from unverified artifacts into a proof-capable role before certification" },
  { id: "producer-proof-delegate-discipline", layer: "artifact-contract", component: "producer-proof-delegate-discipline.mjs", mutable: true, evidence: "witness-audit", purpose: "keep proof delegates from drifting into inspection loops before calling the required producer-proof tool" },
  { id: "swe-producer-proof-demotion", layer: "artifact-contract", component: "swe-producer-proof-demotion.mjs", mutable: true, evidence: "witness-audit", purpose: "demote SWE patches that producer proof proves cannot apply, preserving them as repair evidence instead of gradeable progress" },
  { id: "swe-tool-backed-repair", layer: "artifact-contract", component: "swe-tool-backed-repair.mjs", mutable: true, evidence: "witness-audit", purpose: "route SWE candidate repair through repo tools instead of freeform diff hunk generation" },
  { id: "swe-tool-backed-artifact", layer: "artifact-contract", component: "swe-tool-backed-artifact.mjs", mutable: true, evidence: "witness-audit", purpose: "route SWE delegate finalization through repo tools instead of freeform diff hunk generation" },
  { id: "producer-smoke-proof", layer: "artifact-contract", component: "producer-smoke-proof.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "prove producer-owned artifact/container checks without exposing hidden oracle tests" },
  { id: "artifact-progress-guard", layer: "artifact-contract", component: "artifact-progress-guard.mjs", mutable: true, evidence: "witness-audit", purpose: "halt inspection-only heavy-task loops before they consume the whole wall without an artifact" },
  { id: "pressure-policy", layer: "control", component: "pressure-policy.mjs", mutable: true, evidence: "execution-test", purpose: "convert task pressure into concrete control actions" },
  { id: "evolution-drives", layer: "control", component: "evolution-drives.mjs", mutable: true, evidence: "oracle-verdict", purpose: "survival pressure, curiosity, anti-thrash, and imagination controls" },

  { id: "verify-by-execution", layer: "verification", component: "verify-by-execution.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "external execution firewall for benchmark truth" },
  { id: "acceptance-gate", layer: "verification", component: "acceptance-gate.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "fail-closed pre-return acceptance check" },
  { id: "independent-verify", layer: "verification", component: "independent-verify.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "decorrelated verifier panel and independence scoring" },
  { id: "adversarial-refutation", layer: "verification", component: "adversarial-refutation.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "find counterexamples before certification" },
  { id: "triangulate", layer: "verification", component: "triangulate.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "combine independent evidence without trusting one self-report" },
  { id: "triangulation-runtime-policy", layer: "verification", component: "triangulation-runtime-policy.mjs", mutable: true, evidence: "execution-test", purpose: "bound advisory triangulation separately from execution oracle/probe ledgering" },
  { id: "verifier-fabric", layer: "verification", component: "verifier-fabric.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "per-step node checks, proof guard, and andon tripwire" },
  { id: "certification-policy", layer: "verification", component: "certification-policy.mjs", mutable: false, protected: true, evidence: "oracle-verdict", purpose: "decide when society output must hit the execution oracle" },
  { id: "oracle-boundary", layer: "verification", component: "oracle-boundary.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "make the readiness-to-oracle handoff bounded, audited, and ledgerable" },

  { id: "brain-memory", layer: "memory", component: "brain-memory.mjs", mutable: true, evidence: "oracle-verdict", purpose: "working, episodic, semantic, and procedural memory" },
  { id: "context-pruning", layer: "memory", component: "context-pruning.mjs", mutable: true, evidence: "execution-test", purpose: "keep the active working set high-value under context limits" },
  { id: "member-context-manager", layer: "memory", component: "member-context-manager.mjs", mutable: true, evidence: "witness-audit", purpose: "assemble and compact per-member working context during long turns" },
  { id: "omega-design-context", layer: "self-description", component: "omega-design-context.mjs", mutable: true, evidence: "witness-audit", purpose: "build architecture/transcript/organ-context system instructions for long-context members" },
  { id: "memory-transfer-filter", layer: "memory", component: "memory-transfer-filter.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "transfer generic lessons without exact answer or patch replay" },
  { id: "runtime-recall-bridge", layer: "memory", component: "runtime-recall-bridge.mjs", mutable: true, evidence: "witness-audit", purpose: "bridge brain-memory recall into live member context" },
  { id: "fitness-attribution", layer: "selection", component: "fitness-attribution.mjs", mutable: false, protected: true, evidence: "oracle-verdict", purpose: "credit executed outcomes to measured lineages" },
  { id: "matrix-evolution", layer: "selection", component: "matrix-evolution.mjs", mutable: false, protected: true, evidence: "oracle-verdict", purpose: "promotion, recombination, restage, and convergence decisions" },
  { id: "genome-evolution", layer: "selection", component: "genome-evolution.mjs", mutable: false, protected: true, evidence: "oracle-verdict", purpose: "replication, recombination, contribution prune, and Occam/Bayes gates" },
  { id: "population", layer: "selection", component: "population.mjs", mutable: true, evidence: "oracle-verdict", purpose: "maintain diverse branch/genome variants across roles" },
  { id: "population-selection", layer: "selection", component: "population-selection.mjs", mutable: false, protected: true, evidence: "oracle-verdict", purpose: "select/promote population variants from paired external evidence" },
  { id: "global-worker-lineage", layer: "selection", component: "global-worker-lineage.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "bind global society workers to lineage roster slots" },
  { id: "society-cell-genome", layer: "selection", component: "society-cell-genome.mjs", mutable: true, evidence: "oracle-verdict", purpose: "attach wild DNA variants to task-cell roles and promotion gates" },
  { id: "honest-scoreboard", layer: "selection", component: "honest-scoreboard.mjs", mutable: false, protected: true, evidence: "oracle-verdict", purpose: "count only fresh external pass@1 wins, not recall or pass@k inflation" },
  { id: "fleet-topology", layer: "selection", component: "fleet-topology.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "separate OS process topology from logical lineage slots" },

  { id: "basic-tools", layer: "tools", component: "runtime/basic-tools.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "universal host/web/file/browser tool substrate" },
  { id: "python-runtime", layer: "tools", component: "python-runtime.mjs", mutable: true, evidence: "execution-test", purpose: "bounded Python execution substrate for candidate checks" },
  { id: "tool-lifecycle", layer: "tools", component: "tool-lifecycle.mjs", mutable: true, evidence: "execution-test", purpose: "admit, select, repair, and retire forged tools" },
  { id: "tool-forge-exposure-policy", layer: "tools", component: "tool-forge-exposure-policy.mjs", mutable: true, evidence: "execution-test", purpose: "keep heavy-benchmark prompts lean without hiding forge/improve/searchable forged tools" },
  { id: "tool-context-suitability", layer: "tools", component: "tool-context-suitability.mjs", mutable: true, evidence: "execution-test", purpose: "hide archived file-only local-path tools from container benchmarks while keeping pure helpers searchable" },
  { id: "tool-use-pressure", layer: "tools", component: "tool-use-pressure.mjs", mutable: true, evidence: "witness-audit", purpose: "turn ledger/store evidence into search, use, forge, and repair pressure for cells" },
  { id: "tool-forge-preflight", layer: "tools", component: "tool-forge-preflight.mjs", mutable: true, evidence: "witness-audit", purpose: "force pressured tool lanes to make an early reusable-tool search or forge decision" },
  { id: "tool-compounding", layer: "tools", component: "tool-compounding.mjs", mutable: true, evidence: "execution-test", purpose: "prefer tools that compound into reusable task-solving capability" },
  { id: "organ-forge", layer: "self-modification", component: "organ-forge.mjs", mutable: true, evidence: "execution-test", purpose: "forge new organs behind canary gates" },
  { id: "autonomy-trace-observer", layer: "self-observation", component: "autonomy-trace-observer.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "turn society logs, traces, and audit rows into issue candidates" },
  { id: "society-improvement-organ", layer: "self-modification", component: "society-improvement-organ.mjs", mutable: true, evidence: "witness-audit", purpose: "classify issue candidates into organ, tool, memory, role, scheduler, or source-improvement work" },
  { id: "matrix-feedback-loop", layer: "self-modification", component: "matrix-feedback-loop.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "persist society-owned improvement work as Matrix-gated feedback goals" },
  { id: "self-heal", layer: "self-modification", component: "self-heal.mjs", mutable: true, evidence: "witness-audit", purpose: "watch, repair, prune, and synthesize self-maintenance plans" },
  { id: "self-witness", layer: "self-modification", component: "self-witness.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "detached wiring-health witness" },
  { id: "organ-activation-proof", layer: "self-observation", component: "organ-activation-proof.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "classify catalog organs by concrete runtime activation evidence" },
  { id: "safe-modify", layer: "self-modification", component: "safe-modify.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "atomic guarded self-change with rollback" },
  { id: "repair-organ", layer: "self-modification", component: "repair-organ.mjs", mutable: true, evidence: "execution-test", purpose: "scoped restoration of one broken component" },
  { id: "prune-organ", layer: "self-modification", component: "prune-organ.mjs", mutable: true, evidence: "execution-test", purpose: "remove dead or net-negative components only with no-regression evidence" },
  { id: "source-canary-policy", layer: "self-modification", component: "source-canary-policy.mjs", mutable: false, protected: true, evidence: "oracle-verdict", purpose: "separate bounded smoke canaries from heavy benchmark fitness canaries" },
  { id: "canary-ledger-monitor", layer: "self-modification", component: "canary-ledger-monitor.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "terminate source-fitness canary lanes once enough real ledger rows exist" },
  { id: "source-contract-registry", layer: "self-modification", component: "source-contract-registry.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "declare source-edit contracts that self-patches must preserve" },
  { id: "source-diff-builder", layer: "self-modification", component: "source-diff-builder.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "build anchored source diffs from exact current-code edits" },
  { id: "source-edit-contract-context", layer: "self-modification", component: "source-edit-contract-context.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "render local source contracts before a self-edit" },
  { id: "source-edit-patterns", layer: "self-modification", component: "source-edit-patterns.mjs", mutable: true, evidence: "witness-audit", purpose: "learn reusable source-edit repair patterns from prior failures" },
  { id: "source-nonvacuity", layer: "self-modification", component: "source-nonvacuity.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "reject patches that are syntactic but behaviorally empty" },
  { id: "source-side-effect-policy", layer: "self-modification", component: "source-side-effect-policy.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "reject import-time side effects in self-authored component patches" },
  { id: "source-quality-policy", layer: "self-modification", component: "source-quality-policy.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "reject self-authored source proposals whose verification is only gate/self-certification" },
  { id: "source-patch-preflight", layer: "self-modification", component: "source-patch-preflight.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "preflight candidate source patches before child lineage creation" },
  { id: "source-path-firewall", layer: "self-modification", component: "source-path-firewall.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "block source patches outside allowed RSI paths" },
  { id: "source-regression-fallback", layer: "self-modification", component: "source-regression-fallback.mjs", mutable: false, protected: true, evidence: "oracle-verdict", purpose: "fall back from source regressions to the previous stable lineage" },
  { id: "source-rejection-repair-planner", layer: "self-modification", component: "source-rejection-repair-planner.mjs", mutable: true, evidence: "execution-test", purpose: "turn source gate rejection reasons into scoped repair work" },

  { id: "society-genome", layer: "self-description", component: "society-genome.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "explicit evolvable graph of roles, organs, tools, topology, memory, evidence, and mutation operators" },
  { id: "society-mutation-queue", layer: "self-modification", component: "society-mutation-queue.mjs", mutable: false, protected: true, evidence: "oracle-verdict", purpose: "turn credited society-genome deltas into durable Matrix work" },
  { id: "society-mutation-actuator", layer: "self-modification", component: "society-mutation-actuator.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "convert queued mutations to child-lineage actuation goals" },
  { id: "society-mutation-evaluator", layer: "self-modification", component: "society-mutation-evaluator.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "paired parent/child evaluation for source promotion evidence" },
  { id: "runtime-timebox", layer: "runtime", component: "runtime-timebox.mjs", mutable: true, evidence: "execution-test", purpose: "bounded async/member execution primitives" },
  { id: "heavy-runtime-policy", layer: "runtime", component: "heavy-runtime-policy.mjs", mutable: false, protected: true, evidence: "execution-test", purpose: "protect TB2/SWE from accidental short runtime walls" },
  { id: "runtime-paths", layer: "runtime", component: "runtime-paths.mjs", mutable: false, protected: true, evidence: "witness-audit", purpose: "canonical path resolution for shared runtime artifacts" },
];

export const PROFILE_ORGAN_CATALOG = {
  arc: [
    { id: "arc-candidate-escrow", layer: "task-profile", component: "arc-candidate-escrow.mjs", mutable: true, evidence: "execution-test", purpose: "capture every ARC def solve candidate until oracle grading" },
    { id: "arc-deterministic-candidates", layer: "task-profile", component: "arc-deterministic-candidates.mjs", mutable: true, evidence: "execution-test", purpose: "try deterministic ARC transformations before model spend" },
    { id: "arc-candidate-quality", layer: "task-profile", component: "arc-candidate-quality.mjs", mutable: true, evidence: "execution-test", purpose: "score ARC candidate readiness by train execution" },
    { id: "arc-train-feedback", layer: "task-profile", component: "arc-train-feedback.mjs", mutable: true, evidence: "execution-test", purpose: "convert ARC train failures into reusable correction feedback" },
  ],
};

export const DEFAULT_ORGAN_CATALOG = BASE_SOCIETY_ORGAN_CATALOG;

export const ORGAN_CATALOG_LINKS = [
  ["society-genome", "role-emergence", "declares-role-space"],
  ["role-emergence", "specialist-gap-policy", "detects-missing-capability"],
  ["specialist-gap-policy", "spawn-specialist", "requests-verified-specialist"],
  ["role-emergence", "lineage-society", "assigns-roles"],
  ["lineage-society", "lineage-execution", "routes-member-turns"],
  ["lineage-execution", "lineage-ledger", "records-run"],
  ["lineage-ledger", "lineage-memory", "anchors-inheritance"],
  ["lineage-ledger", "fitness-attribution", "supplies-lineage-evidence"],

  ["society-genome", "society-workboard", "declares-task-ecology"],
  ["benchmark-selection", "benchmark-fair-queue", "orders-selected-work"],
  ["benchmark-fair-queue", "society-workboard", "feeds-workboard"],
  ["society-workboard", "task-batch-tree", "exposes-task-cells"],
  ["task-batch-tree", "elastic-task-tree", "opens-elastic-branches"],
  ["elastic-task-tree", "task-cell-capacity", "sizes-task-cells"],
  ["task-batch-tree", "task-profile", "profiles-cells"],
  ["task-profile", "task-freshness", "guards-active-task"],
  ["task-freshness", "task-attempt-store", "records-activation"],
  ["task-attempt-store", "task-rotation-policy", "feeds-rotation"],
  ["task-rotation-policy", "benchmark-fair-queue", "returns-work"],
  ["task-cell-capacity", "task-cell-context", "allocates-cell-state"],
  ["task-cell-context", "society-cell-committee", "opens-committee"],
  ["society-cell-committee", "society-cell-genome", "assigns-cell-dna"],
  ["society-cell-committee", "cell-staffing-policy", "requires-staffing"],
  ["cell-staffing-policy", "task-cell-scheduler", "bounds-role-waves"],
  ["task-cell-scheduler", "task-cell-mesh-protocol", "coordinates-waves"],
  ["task-freshness", "decompose-tree", "permits-current-work"],
  ["task-freshness", "task-cell-mesh-protocol", "opens-current-cell-mesh"],
  ["task-cell-scheduler", "delegate-discipline", "delegates-role-contracts"],
  ["task-cell-scheduler", "delegate-soft-finalize", "reserves-synthesis-time"],
  ["delegate-discipline", "task-cell-role-evidence", "requires-evidence"],
  ["task-cell-role-evidence", "task-cell-mesh-protocol", "feeds-role-outcomes"],
  ["task-cell-mesh-protocol", "brain-memory", "shares-role-state"],
  ["task-cell-role-evidence", "task-cell-artifact-policy", "feeds-artifact-gate"],
  ["task-cell-artifact-policy", "artifact-finalizer", "requests-final-artifact"],
  ["task-cell-role-evidence", "candidate-artifact-repair", "supplies-committee-evidence"],
  ["artifact-finalizer", "candidate-artifact-repair", "supplies-draft-artifacts"],
  ["artifact-finalizer", "swe-tool-backed-artifact", "routes-swe-final-artifact-through-tools"],
  ["swe-tool-backed-artifact", "candidate-oracle-readiness", "feeds-tool-built-swe-candidate"],
  ["swe-tool-backed-artifact", "candidate-patch-nonvacuity", "must-produce-material-patch"],
  ["candidate-artifact-repair", "candidate-oracle-readiness", "feeds-repaired-candidate"],
  ["candidate-artifact-repair", "swe-tool-backed-repair", "routes-swe-patch-repair-through-tools"],
  ["swe-tool-backed-repair", "candidate-oracle-readiness", "feeds-tool-built-swe-candidate"],
  ["swe-tool-backed-repair", "candidate-patch-nonvacuity", "must-produce-material-patch"],
  ["task-cell-artifact-policy", "producer-proof-obligation", "requires-proof-before-heavy-certification"],
  ["producer-proof-obligation", "producer-proof-delegate-discipline", "enforces-proof-role-tool-discipline"],
  ["producer-proof-obligation", "candidate-artifact-repair", "routes-proof-retry-repair"],
  ["producer-proof-delegate-discipline", "producer-smoke-proof", "forces-public-smoke-proof-call"],
  ["producer-proof-delegate-discipline", "candidate-oracle-readiness", "prevents-proofless-heavy-certification"],
  ["producer-proof-obligation", "producer-smoke-proof", "delegates-public-proof-runner"],
  ["producer-proof-obligation", "tb2-work-container-quality", "requires-semantic-container-proof"],
  ["artifact-progress-guard", "tb2-work-container-quality", "supplies-container-diff-shape"],
  ["tb2-work-container-quality", "producer-smoke-proof", "blocks-shallow-smoke-proof"],
  ["tb2-work-container-quality", "candidate-artifact-repair", "supplies-semantic-weak-repair-evidence"],
  ["producer-proof-obligation", "candidate-oracle-readiness", "prevents-unverified-heavy-candidates"],
  ["tb2-work-container-quality", "candidate-oracle-readiness", "prevents-shallow-container-verification"],
  ["delegate-discipline", "producer-smoke-proof", "requires-public-smoke-proof"],
  ["producer-smoke-proof", "candidate-oracle-readiness", "marks-producer-verified-candidate"],
  ["producer-smoke-proof", "candidate-patch-nonvacuity", "producer-proof-cannot-promote-dummy-patch"],
  ["candidate-patch-nonvacuity", "candidate-submission-quality", "penalizes-vacuous-swe-patches"],
  ["candidate-patch-nonvacuity", "candidate-oracle-readiness", "blocks-vacuous-swe-verification"],
  ["candidate-oracle-readiness", "oracle-boundary", "hands-off-verified-candidate"],
  ["oracle-boundary", "acceptance-gate", "preserves-accepted-candidate-set"],
  ["oracle-boundary", "certification-policy", "emits-audited-oracle-transition"],
  ["oracle-boundary", "post-oracle-repair-plan", "feeds-failed-oracle-contract"],
  ["post-oracle-repair-plan", "task-cell-scheduler", "injects-next-cell-repair-contract"],
  ["post-oracle-repair-plan", "candidate-artifact-repair", "targets-repair-candidate"],
  ["post-oracle-repair-plan", "society-improvement-organ", "routes-reusable-loop-gap"],
  ["candidate-oracle-readiness", "autonomy-trace-observer", "emits-artifact-quality-gap"],
  ["candidate-artifact-repair", "acceptance-gate", "submits-single-repaired-artifact"],
  ["task-cell-mesh-protocol", "delegate-discipline", "coordinates-artifacts"],
  ["delegate-discipline", "artifact-progress-guard", "enforces-tool-loop-progress"],
  ["artifact-progress-guard", "artifact-finalizer", "halts-for-synthesis"],
  ["artifact-progress-guard", "producer-smoke-proof", "requires-proof-after-artifact"],
  ["delegate-soft-finalize", "artifact-finalizer", "runs-before-hard-wall"],
  ["decompose-tree", "reasoning-frontier", "opens-frontier"],
  ["reasoning-frontier", "delegate-discipline", "requires-artifacts"],
  ["delegate-discipline", "artifact-finalizer", "salvages-artifact"],

  ["evolution-drives", "pressure-policy", "sets-pressure"],
  ["pressure-policy", "decompose-tree", "controls-demand"],
  ["pressure-policy", "tool-lifecycle", "controls-forge-pressure"],
  ["pressure-policy", "reasoning-frontier", "controls-exploration"],

  ["brain-memory", "context-pruning", "selects-working-set"],
  ["brain-memory", "runtime-recall-bridge", "feeds-live-recall"],
  ["runtime-recall-bridge", "member-context-manager", "injects-recall"],
  ["omega-design-context", "member-context-manager", "anchors-system-context"],
  ["omega-design-context", "task-cell-context", "describes-cell-organs"],
  ["omega-design-context", "society-improvement-organ", "preserves-owner-architecture"],
  ["member-context-manager", "context-pruning", "keeps-bounded"],
  ["memory-transfer-filter", "runtime-recall-bridge", "filters-transfer"],
  ["context-pruning", "delegate-discipline", "bounds-context"],
  ["brain-memory", "reasoning-frontier", "recalls-priors"],
  ["brain-memory", "lineage-memory", "partitions-by-lineage"],
  ["lineage-memory", "brain-memory", "inherits-memory"],

  ["basic-tools", "python-runtime", "provides-execution"],
  ["basic-tools", "tool-lifecycle", "provides-tool-surface"],
  ["basic-tools", "tool-forge-exposure-policy", "provides-tool-surface"],
  ["python-runtime", "verify-by-execution", "executes-checks"],
  ["tool-forge-exposure-policy", "tool-lifecycle", "exposes-forge-meta-tools"],
  ["tool-forge-exposure-policy", "tool-compounding", "exposes-searchable-forged-archive"],
  ["tool-forge-exposure-policy", "tool-context-suitability", "routes-searchable-archive-through-context-policy"],
  ["tool-context-suitability", "tool-lifecycle", "filters-lifecycle-selection-pool"],
  ["tool-context-suitability", "tool-forge-preflight", "keeps-required-search-container-appropriate"],
  ["tool-forge-exposure-policy", "tool-use-pressure", "exposes-tool-actions"],
  ["tool-forge-exposure-policy", "tool-forge-preflight", "exposes-preflight-actions"],
  ["tool-use-pressure", "tool-compounding", "requests-reuse-evidence"],
  ["tool-use-pressure", "tool-lifecycle", "requests-repair"],
  ["tool-use-pressure", "organ-forge", "requests-new-capability"],
  ["tool-use-pressure", "tool-forge-preflight", "forces-early-tool-decision"],
  ["tool-forge-preflight", "tool-lifecycle", "requires-search-before-direct-work"],
  ["tool-forge-preflight", "tool-compounding", "requires-reuse-or-forge-decision"],
  ["tool-lifecycle", "tool-compounding", "scores-reuse"],
  ["tool-compounding", "organ-forge", "steers-forge"],
  ["tool-lifecycle", "organ-forge", "requests-new-tools"],
  ["organ-forge", "tool-lifecycle", "registers-admitted-tools"],

  ["self-witness", "autonomy-trace-observer", "supplies-health-traces"],
  ["self-witness", "organ-activation-proof", "supplies-runtime-proof-surface"],
  ["organ-activation-proof", "autonomy-trace-observer", "separates-active-from-missing-organs"],
  ["autonomy-trace-observer", "society-improvement-organ", "supplies-issue-candidates"],
  ["brain-memory", "society-improvement-organ", "supplies-priors"],
  ["society-improvement-organ", "repair-organ", "plans-organ-repair"],
  ["society-improvement-organ", "organ-forge", "plans-new-organs"],
  ["society-improvement-organ", "tool-lifecycle", "plans-tool-improvement"],
  ["society-improvement-organ", "brain-memory", "plans-memory-policy"],
  ["society-improvement-organ", "matrix-feedback-loop", "emits-gated-feedback"],
  ["matrix-feedback-loop", "society-mutation-queue", "routes-source-work"],

  ["delegate-discipline", "acceptance-gate", "submits-artifact"],
  ["acceptance-gate", "verify-by-execution", "requires-execution"],
  ["adversarial-refutation", "triangulate", "supplies-refutation"],
  ["independent-verify", "triangulate", "supplies-independent-evidence"],
  ["verify-by-execution", "triangulate", "supplies-execution-evidence"],
  ["runtime-timebox", "triangulation-runtime-policy", "bounds-advisory-verifiers"],
  ["triangulation-runtime-policy", "triangulate", "sets-runtime-budget"],
  ["triangulate", "certification-policy", "feeds-certification"],
  ["certification-policy", "fitness-attribution", "emits-oracle-verdict"],
  ["verifier-fabric", "certification-policy", "guards-regression"],

  ["fitness-attribution", "matrix-evolution", "scores-lineages"],
  ["matrix-evolution", "genome-evolution", "selects-next-generation"],
  ["genome-evolution", "population", "allocates-replicas"],
  ["population", "population-selection", "selects-variants"],
  ["population-selection", "global-worker-lineage", "assigns-global-slots"],
  ["population", "fleet-topology", "plans-slots"],
  ["global-worker-lineage", "lineage-society", "binds-members"],
  ["fleet-topology", "lineage-society", "binds-slots"],
  ["society-cell-genome", "fitness-attribution", "credits-cell-dna"],
  ["honest-scoreboard", "fitness-attribution", "filters-real-wins"],

  ["self-witness", "self-heal", "reports-health"],
  ["self-heal", "repair-organ", "plans-repair"],
  ["self-heal", "prune-organ", "plans-prune"],
  ["self-heal", "organ-forge", "plans-synthesis"],
  ["repair-organ", "safe-modify", "requests-safe-change"],
  ["prune-organ", "safe-modify", "requests-safe-removal"],
  ["organ-forge", "safe-modify", "requests-safe-admission"],
  ["safe-modify", "society-mutation-queue", "requires-external-gate"],
  ["source-path-firewall", "source-patch-preflight", "bounds-paths"],
  ["source-contract-registry", "source-edit-contract-context", "renders-contracts"],
  ["source-edit-contract-context", "source-diff-builder", "guides-edits"],
  ["source-diff-builder", "source-patch-preflight", "submits-diff"],
  ["source-edit-patterns", "source-diff-builder", "supplies-patterns"],
  ["source-patch-preflight", "source-nonvacuity", "guards-nonvacuity"],
  ["source-nonvacuity", "source-side-effect-policy", "guards-import-side-effects"],
  ["source-side-effect-policy", "source-quality-policy", "guards-self-certification"],
  ["source-quality-policy", "source-canary-policy", "requires-canary"],
  ["source-canary-policy", "canary-ledger-monitor", "bounds-sample-runtime"],
  ["canary-ledger-monitor", "population-selection", "delivers-sample-rows"],
  ["source-canary-policy", "society-mutation-evaluator", "sets-eval-budget"],
  ["source-rejection-repair-planner", "source-diff-builder", "plans-repair-edit"],
  ["source-regression-fallback", "safe-modify", "restores-stable"],

  ["society-genome", "society-mutation-queue", "emits-mutation-proposals"],
  ["society-mutation-queue", "society-mutation-actuator", "plans-source-change"],
  ["society-mutation-actuator", "society-mutation-evaluator", "requires-paired-eval"],
  ["society-mutation-evaluator", "matrix-evolution", "supplies-promotion-evidence"],
  ["society-mutation-evaluator", "safe-modify", "gates-promotion"],
  ["runtime-timebox", "lineage-execution", "bounds-member-turns"],
  ["heavy-runtime-policy", "runtime-timebox", "sets-heavy-walls"],
  ["heavy-runtime-policy", "task-cell-scheduler", "protects-heavy-waves"],
  ["runtime-paths", "lineage-execution", "resolves-runtime-paths"],

  ["task-profile", "arc-deterministic-candidates", "activates-arc-profile"],
  ["arc-deterministic-candidates", "arc-candidate-quality", "proposes-candidates"],
  ["arc-candidate-quality", "arc-candidate-escrow", "admits-gradeable-candidates"],
  ["arc-candidate-escrow", "arc-train-feedback", "records-train-feedback"],
  ["arc-train-feedback", "delegate-discipline", "feeds-correction"],
  ["python-runtime", "arc-candidate-quality", "executes-train-checks"],
];

function cleanProfile(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "");
}

export function profileFromTaskKey(key = "") {
  const text = String(key || "").trim().toLowerCase();
  const m = text.match(/^([a-z0-9_-]+):/);
  return cleanProfile(m ? m[1] : text);
}

export function profileFromTaskEcology(taskEcology = null) {
  const current = taskEcology && taskEcology.currentKey;
  const fromCurrent = profileFromTaskKey(current);
  if (fromCurrent) return fromCurrent;
  for (const key of [
    ...((taskEcology && taskEcology.batchKeys) || []),
    ...((taskEcology && taskEcology.workboardKeys) || []),
  ]) {
    const p = profileFromTaskKey(key);
    if (p) return p;
  }
  return "";
}

function withProfile(row, profile = "") {
  return profile ? { ...row, profiles: [profile] } : { ...row };
}

export function societyOrganCatalog({ taskEcology = null, profile = "" } = {}) {
  const activeProfile = cleanProfile(profile) || profileFromTaskEcology(taskEcology);
  const byId = new Map();
  for (const row of BASE_SOCIETY_ORGAN_CATALOG) byId.set(row.id, { ...row });
  for (const row of PROFILE_ORGAN_CATALOG[activeProfile] || []) byId.set(row.id, withProfile(row, activeProfile));
  return [...byId.values()];
}

export function organCatalogEdges(organs = DEFAULT_ORGAN_CATALOG) {
  const ids = new Set((Array.isArray(organs) ? organs : []).map((o) => o && o.id).filter(Boolean));
  const seen = new Set();
  const edges = [];
  const add = (from, to, kind) => {
    if (!ids.has(from) || !ids.has(to) || from === to) return;
    const key = from + "\0" + to + "\0" + kind;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ from, to, kind });
  };
  if (ids.has("society-genome")) {
    for (const id of ids) if (id !== "society-genome") add("society-genome", id, "declares-organ");
  }
  for (const [from, to, kind] of ORGAN_CATALOG_LINKS) add(from, to, kind);
  return edges;
}

export function disconnectedOrganIds(organs = DEFAULT_ORGAN_CATALOG, edges = organCatalogEdges(organs)) {
  const ids = new Set((Array.isArray(organs) ? organs : []).map((o) => o && o.id).filter(Boolean));
  const connected = new Set();
  for (const edge of edges || []) {
    if (ids.has(edge.from)) connected.add(edge.from);
    if (ids.has(edge.to)) connected.add(edge.to);
  }
  return [...ids].filter((id) => !connected.has(id));
}

export function summarizeOrganCatalog(organs = DEFAULT_ORGAN_CATALOG) {
  const summary = {};
  for (const organ of Array.isArray(organs) ? organs : []) {
    const layer = organ && organ.layer || "unknown";
    summary[layer] = (summary[layer] || 0) + 1;
  }
  return summary;
}

function runSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("FAIL", name); } };
  const base = societyOrganCatalog();
  const arc = societyOrganCatalog({ taskEcology: { currentKey: "arc:abc123" } });
  const arcEdges = organCatalogEdges(arc);
  ok("base: includes memory + tools + self-modification", ["brain-memory", "tool-lifecycle", "safe-modify"].every((id) => base.some((o) => o.id === id)));
  ok("base: includes design context organ", base.some((o) => o.id === "omega-design-context"));
  ok("base: includes society improvement organ", ["autonomy-trace-observer", "society-improvement-organ", "matrix-feedback-loop"].every((id) => base.some((o) => o.id === id)));
  ok("base: protected gates immutable", base.filter((o) => o.protected).every((o) => o.mutable === false));
  ok("base: no mutable organ's file is hard-denied by the source-path firewall", base.filter((o) => o.mutable).every((o) => !isHardDeniedSourceFile(organComponentPath(o.component))));
  ok("profile: no mutable ARC organ's file is hard-denied", Object.values(PROFILE_ORGAN_CATALOG).flat().filter((o) => o.mutable).every((o) => !isHardDeniedSourceFile(organComponentPath(o.component))));
  ok("base: the host tool boundary is operator-only", base.some((o) => o.id === "basic-tools" && o.mutable === false && o.protected === true));
  ok("profile: arc adds ARC organs", arc.some((o) => o.id === "arc-candidate-escrow") && arc.some((o) => o.id === "arc-train-feedback"));
  ok("profile: no duplicate organ ids", new Set(arc.map((o) => o.id)).size === arc.length);
  ok("summary: counts layers", summarizeOrganCatalog(base).verification >= 1 && summarizeOrganCatalog(base).memory >= 1);
  ok("graph: no disconnected ARC organs", disconnectedOrganIds(arc, arcEdges).length === 0);
  ok("graph: memory/tool/self-write flows are explicit",
    arcEdges.some((e) => e.from === "brain-memory" && e.to === "context-pruning") &&
    arcEdges.some((e) => e.from === "omega-design-context" && e.to === "member-context-manager") &&
    arcEdges.some((e) => e.from === "tool-lifecycle" && e.to === "organ-forge") &&
    arcEdges.some((e) => e.from === "society-mutation-queue" && e.to === "society-mutation-actuator"));
  ok("graph: traces flow through society improvement organ",
    arcEdges.some((e) => e.from === "autonomy-trace-observer" && e.to === "society-improvement-organ") &&
    arcEdges.some((e) => e.from === "society-improvement-organ" && e.to === "matrix-feedback-loop"));
  console.log("[organ-catalog-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  runSelftest();
}
