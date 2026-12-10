// source-path-firewall — the niche-construction firewall as a single source of truth.
//
// Rule (owner research, DGM empirics): no organ may edit its own success criterion. Files
// that DEFINE reward, selection, verification, or this firewall itself are operator-only —
// a self-edit touching them must be refused at EVERY stage (proposal, autopilot selection,
// promotion gate), because proposals created before a firewall tightening would otherwise
// grandfather through stages that only classify at proposal time. Live case 2026-07-03:
// two pre-firewall swe-adapter.mjs rewrites sat amendment-ready and reached the fitness
// canary; one of them deleted the official eval driver with a fabricated verification plan.

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_PATH_FIREWALL_PROTOCOL = "omega-source-path-firewall/v0";

export const HARD_DENY_SOURCE_PATTERNS = [
  /(^|\/)source-nonvacuity\.mjs$/,          // the no-op negative control
  /(^|\/)source-contract-registry\.mjs$/,   // behavioral contracts
  /(^|\/)source-contract-definitions\.mjs$/, // the contracts themselves: probes and clauses (C3b round 2, ruling 75 (e))
  /(^|\/)source-patch-preflight\.mjs$/,     // diff preflight
  /(^|\/)source-quality-policy\.mjs$/,      // proposal quality negative controls
  /(^|\/)source-diff-builder\.mjs$/,        // anchored-edit builder (edit integrity)
  /(^|\/)source-path-firewall\.mjs$/,       // THIS firewall (self-protection)
  /(^|\/)proposer-provenance-store\.mjs$/,  // controller-owned proposal origin and immutable lineage binding
  /(^|\/)source-touched-paths\.mjs$/,       // the firewall's input: the paths git says a proposal touches
  /(^|\/)honest-scoreboard\.mjs$/,          // the fitness definition
  /(^|\/)population-selection\.mjs$/,       // the selection rule
  /(^|\/)champion-candidate\.mjs$/,         // fitness comparison
  /(^|\/)promotion-observer\.mjs$/,         // regression watchdog
  /(^|\/)promotion-ladder\.mjs$/,           // tier decisions
  /(^|\/)verify-by-execution\.mjs$/,        // the executed verifier
  /(^|\/)acceptance-gate\.mjs$/,            // acceptance gate
  /(^|\/)matrix-evolution\.mjs$/,           // Wilson/promotionDecision math
  /(^|\/)genome-evolution\.mjs$/,           // wilsonInterval
  /(^|\/)rsi-git-matrix\.mjs$/,             // the promotion substrate itself
  // ENFORCEMENT DRIVERS (2026-07-03 review fix): protecting reward DEFINITIONS while leaving
  // the code that INVOKES the checks editable lets a self-edit simply delete the check call.
  /(^|\/)matrix-autopilot\.mjs$/,           // selection-time firewall check + promote actions
  /(^|\/)society-mutation-evaluator\.mjs$/, // paired mutation evaluation defines promotion success
  /(^|\/)society-mutation-actuator\.mjs$/,  // promotion-evidence decision for queued society changes
  /(^|\/)society-mutation-queue\.mjs$/,     // mutation protocol and terminal-state selection
  /(^|\/)matrix-society-mutations\.mjs$/,   // runtime evaluation inputs, thresholds and evidence persistence
  /(^|\/)fleet-pulse\.mjs$/,                // spawns autopilot --promote, plans demote-source
  /(^|\/)autonomy-trace-observer\.mjs$/,    // the issue sensor feeding the improvement loop
  /(^|\/)global-worker-lineage\.mjs$/,      // lineage binding = fitness attribution integrity
  /(^|\/)task-attempt-store\.mjs$/,         // durable attempt/skip state feeding rotation
  /(^|\/)omega-org\.mjs$/,                  // monolithic runtime invokes every acceptance/safety gate
  /(^|\/)grading-service\.mjs$/,            // the grading process (C3b 2a): runs every ARC/GAIA/finance grade
  /(^|\/)gate-grading\.mjs$/,               // the promote gate's own grading of canary answers (C3b 2a follow-up)
  /(^|\/)gate-grading-inputs\.mjs$/,        // the gate's pre-lane digests of the data files it grades against (C3b 2a close)
  /(^|\/)gate-reference-loader\.mjs$/,      // the gate's blob-pinned reference loader process (C3b 2b1, ruling 64 (1))
  /(^|\/)runtime-paths\.mjs$/,              // resolves the paths and the Python the reference loader's adapters use (C3b 2b close, ruling 75 (a))
  /(^|\/)gate-harness-grading\.mjs$/,       // the gate's own grading of recorded SWE/TB2 artifacts (C3b 2b2)
  /(^|\/)harness-grading\.mjs$/,            // the gate's blob-pinned SWE/TB2 harness grader process (C3b 2b2)
  /(^|\/)harness-tasks\.mjs$/,              // the SWE/TB2 task loaders: what a reference is (C3b 2b2)
  /(^|\/)swe-verdict\.mjs$/,                // the SWE-bench Pro grade of one patch (C3b 2b2)
  /(^|\/)swe-pro-driver\.mjs$/,             // the vendored official SWE-bench Pro eval driver (C3b 2b2)
  /(^|\/)tb2-verdict\.mjs$/,                // the Terminal-Bench grade of one artifact (C3b 2b2)
  /(^|\/)tb2-verifier-process-hygiene\.mjs$/, // wraps the TB2 grader's own command (C3b 2b2: on the grading path)
  /(^|\/)source-contract-child\.mjs$/,      // the child process that runs one source contract on a candidate
  /(^|\/)canary-ledger-monitor\.mjs$/,      // starts a fitness-canary runner and decides when its lane ends
  /(^|\/)(behaviour-sandbox|canary-sandbox|canary-sandbox-cli|canary-model-stub|model-proxy|sandbox-hold|runner-ctx|runner-agent-loads)\.mjs$/, // the behaviour sandbox, its lane wiring, its model stub and proxy and the gate's hold on its verdicts (known issue #84)
  /(^|\/)landlock-exec\.py$/,               // the sandbox's Landlock and seccomp helper (known issue #84)
  /(^|\/)harden-process\.mjs$/,             // P-POLL B1's runner freeze; lands with B1
  /(^|\/)harden-process\.test\.mjs$/,        // B1's test of that freeze and of the genome policy-env allowlist; lands with B1
  /(^|\/)operator-only-env\.json$/,          // B1's list of the operator-only OMEGA_ORG_* names a genome cannot set; lands with B1
  /(^|\/)lineage-execution\.mjs$/,          // builds a lineage member worker's environment from its genome (lineageWorkerEnv; ruling 89)
  /(^|\/)policy-governance(-operator|-secrets)?\.mjs$/, // what a genome policy violation does, the operator's clear and the passphrase drop (C3b rounds 2 and 3)
  /(^|\/)runner-intrinsics\.mjs$/,          // the runner's first freeze, by name as well as by its directory
  /(^|\/)basic-tools\.mjs$/,                // host execution/file capability boundary
  /(^|\/)candidate-oracle-readiness\.mjs$/, // producer-proof admission gate
  /(^|\/)oracle-boundary\.mjs$/,            // held-out oracle boundary
  /(^|\/)certification-policy\.mjs$/,        // terminal-verdict reuse policy
  /(^|\/)task-cell-certification-policy\.mjs$/,
  /(^|\/)independent-verify\.mjs$/,          // independent verification verdict
  /(^|\/)adversarial-refutation\.mjs$/,      // adversarial evidence admission
  /(^|\/)triangulate\.mjs$/,                 // corroboration decision
  /(^|\/)producer-smoke-proof\.mjs$/,        // producer execution-proof admission
  /(^|\/)sync-file-lock\.mjs$/,              // cross-process state integrity
  /(^|\/)matrix-goal-state\.mjs$/,           // autonomous goal lifecycle/backpressure
  /(^|\/)fleet-topology\.mjs$/,              // process-count and queue topology boundary
  // Benchmark adapters ARE the oracle: runOfficialTests/oracle() inside them define reward.
  /(^|\/).*adapter\.mjs$/,                  // grading oracles (swe/tb2/gaia/finance/arc)
  /(^|\/)tb2-oom-policy\.mjs$/,             // decides which tb2 grades are accepted
  /(^|\/)source-canary-policy\.mjs$/,       // canary sizing = gate parameters
  /(^|\/)heavy-runtime-policy\.mjs$/,       // wall floors that bound canary/verifier runs
  /(^|\/)(gold|answer-key|oracle-gold|secret)/i,
];

// HARD_DENY_SOURCE_PATTERNS is the per-file-name half of the rule. The directory rule below is the other half, so
// decide with hardDeniedSourceFiles() / isHardDeniedSourceFile() (or hardDenyReason()), never with the list alone.
// The paths every stage passes in come from source-touched-paths.mjs (git's own view of the patch and of the candidate
// commit, C3b), never from patch headers alone.

// THE RUNNER'S SPLIT-OUT MODULES (2026-10-22, round-0d item C3, option A). omega-org.mjs is denied above because it
// invokes every acceptance and safety gate. The code it invokes now lives in the modules under rsi/runtime/omega-org/,
// and none of them matched an entry above, so a proposal could rewrite the GAIA grader (benchmark-graders.mjs), the
// oracle router or the verifier as ordinary source. The directory is now DEFAULT-DENY: every path under it (any path
// segment named omega-org, in any letter case) is hard-denied unless it is exactly rsi/runtime/omega-org/<name> with
// <name> listed in OMEGA_ORG_EDITABLE_MODULES with a written reason. A file added to the directory later is denied
// until an operator lists it, and a name the patterns above deny stays denied even if it is listed.
// The modules that stay denied, by job (reviewed 2026-10-22):
//   grading and win freshness: benchmark-graders (gaiaScore, financeMatch, numericMatch, the ARC checker),
//                              oracle-verdicts and finance-verdict (the grade decisions the grading service runs, C3b 2a),
//                              finance-figures (figure parsing those use), candidate-memory-runtime (marks
//                              memory-seeded candidates, which never count as fresh wins)
//   grading isolation:         grading-client (starts the grading service from the pinned base commit), task-reference
//                              (strips the reference fields from every task at load time), runner-intrinsics (freezes the
//                              intrinsic prototypes before any editable module is evaluated, C3b 2a follow-up)
//   gating and admission:      candidate-gating-runtime, arc-preflight-runtime, candidate-runtime,
//                              candidate-postprocess-runtime, worker-tool-wrappers, specialist-runtime,
//                              plateau-detector-runtime, runtime-security-policy, failure-distillation-runtime,
//                              tool-library-runtime (quarantines benchmark-leak tools)
//   oracle and its input:      oracle-router, post-oracle-runtime, candidate-artifacts, swe-candidate-runtime,
//                              delegate-artifact-runtime
//   verification:              verifier-runtime, triangulation-runtime, producer-proof-runtime, task-runtime,
//                              cell-committee-runtime
//   promotion and goals:       evolution-runtime, runtime-selftests, fleet-loop, matrix-governance-runtime,
//                              matrix-member-tools, worker-runtime
//   ledgers and shared state:  post-oracle-runtime, member-reliability-runtime, mesh-persistence, json-store,
//                              fleet-queue-runtime, lineage-worker-runtime, consciousness-runtime
//   host capability:           worker-tools (builds the toolset on basic-tools.mjs), arc-python-runtime, provider-runtime
//   strategy that holds a guard (editable only once the guard moves to a denied file): worker-prompt (recall-time
//                              answer sanitizer), decomposition-runtime (briefText, the task view that withholds ARC
//                              test outputs), society-mesh-runtime (the same view for delegates), delegate-runtime
//                              (producer-proof delegate discipline), worker-result-runtime (when a subtask must
//                              finalize), arc-candidates (reads the whole task object, test outputs included)
// scripts/check-rsi-firewall.mjs (`pnpm check:rsi-firewall`, a blocking step of the CI verify job) fails when an entry
// below has no reason, names a file that is not there, or names a grading, gating, oracle, verifier, promotion,
// ledger or firewall module.
export const OMEGA_ORG_MODULE_DIR = "rsi/runtime/omega-org/";
export const OMEGA_ORG_EDITABLE_MODULES = Object.freeze({
  "society-genome-runtime.mjs":
    "Role mandates per benchmark (SWE_ROLE_MANDATES, mandateFor) and the advisory curiosity hints: the strategy text " +
    "that role.* and society-genome mutations target. It grades, gates, admits, certifies and promotes nothing, writes " +
    "no ledger (only society-genome audit rows) and builds no task view.",
});

const OMEGA_ORG_DIRECTORY_SEGMENT = /(^|\/)omega-org\//i;

function editableOmegaOrgModule(file) {
  if (!file.startsWith(OMEGA_ORG_MODULE_DIR)) return false;
  const name = file.slice(OMEGA_ORG_MODULE_DIR.length);
  return !!name && !name.includes("/") && Object.prototype.hasOwnProperty.call(OMEGA_ORG_EDITABLE_MODULES, name);
}

/** Why a repo-normalized path is hard-denied, or null when the firewall lets it through. */
export function hardDenyReason(file) {
  const f = String(file || "").trim();
  if (!f) return null;
  if (HARD_DENY_SOURCE_PATTERNS.some((re) => re.test(f))) return "on the hard-deny list (success-criterion, gate or boundary file)";
  if (OMEGA_ORG_DIRECTORY_SEGMENT.test(f) && !editableOmegaOrgModule(f)) {
    return "under " + OMEGA_ORG_MODULE_DIR + ", which is default-deny, and not on its editable-module list";
  }
  return null;
}

/** Files (already repo-normalized) that hit the hard-deny firewall. */
export function hardDeniedSourceFiles(files = []) {
  const list = Array.isArray(files) ? files : [files];
  return [...new Set(list.map((f) => String(f || "").trim()).filter(Boolean))]
    .filter((f) => hardDenyReason(f) !== null);
}

export function isHardDeniedSourceFile(file) {
  return hardDeniedSourceFiles([file]).length > 0;
}

function runSelftest() {
  let pass = 0, fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[source-path-firewall-selftest] FAIL " + name); } };
  // Allow examples must name files that exist (read-only check), or the case passes on a typo.
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const allowedExisting = (f) => existsSync(resolve(repoRoot, f)) && !isHardDeniedSourceFile(f);
  ok("swe adapter denied", isHardDeniedSourceFile("rsi/runtime/swe-adapter.mjs"));
  ok("tb2 adapter denied", isHardDeniedSourceFile("rsi/runtime/tb2-adapter.mjs"));
  ok("selection rule denied", isHardDeniedSourceFile("rsi/components/population-selection.mjs"));
  ok("oom policy denied", isHardDeniedSourceFile("rsi/components/tb2-oom-policy.mjs"));
  ok("source quality policy denied", isHardDeniedSourceFile("rsi/components/source-quality-policy.mjs"));
  ok("firewall protects itself", isHardDeniedSourceFile("rsi/components/source-path-firewall.mjs"));
  ok("firewall protects its input (git's touched-path reader)", isHardDeniedSourceFile("rsi/components/source-touched-paths.mjs"));
  ok("grading service denied (C3b 2a)", isHardDeniedSourceFile("rsi/runtime/grading-service.mjs") && isHardDeniedSourceFile("rsi/runtime/omega-org/oracle-verdicts.mjs") && isHardDeniedSourceFile("rsi/runtime/omega-org/grading-client.mjs"));
  ok("the gate's own grading and the runner's freeze denied (C3b 2a follow-up)", isHardDeniedSourceFile("rsi/runtime/gate-grading.mjs") && isHardDeniedSourceFile("rsi/runtime/omega-org/runner-intrinsics.mjs"));
  ok("ruling 57 (4): the canary monitor and both freezes denied by name", ["rsi/components/canary-ledger-monitor.mjs", "rsi/runtime/harden-process.mjs", "rsi/runtime/omega-org/runner-intrinsics.mjs"].every((f) => /hard-deny list/.test(String(hardDenyReason(f)))));
  ok("the behaviour sandbox files denied by name (known issue #84)", ["rsi/components/behaviour-sandbox.mjs", "rsi/components/canary-sandbox.mjs", "rsi/components/canary-sandbox-cli.mjs", "rsi/components/canary-model-stub.mjs", "rsi/components/model-proxy.mjs", "rsi/components/sandbox-hold.mjs", "rsi/components/landlock-exec.py"].every((f) => /hard-deny list/.test(String(hardDenyReason(f)))));
  ok("the gate's input digests and the contract child denied (C3b 2a close)", isHardDeniedSourceFile("rsi/runtime/gate-grading-inputs.mjs") && isHardDeniedSourceFile("rsi/components/source-contract-child.mjs"));
  ok("the gate's pinned reference loader denied by name (C3b 2b1)", /hard-deny list/.test(String(hardDenyReason("rsi/runtime/gate-reference-loader.mjs"))));
  ok("the reference loader's path resolver denied by name (C3b 2b close)", /hard-deny list/.test(String(hardDenyReason("rsi/components/runtime-paths.mjs"))));
  ok("the SWE/TB2 grading path denied by name (C3b 2b2)", ["rsi/runtime/gate-harness-grading.mjs", "rsi/runtime/harness-grading.mjs", "rsi/runtime/harness-tasks.mjs", "rsi/runtime/swe-verdict.mjs", "rsi/runtime/swe-pro-driver.mjs", "rsi/runtime/tb2-verdict.mjs", "rsi/components/tb2-verifier-process-hygiene.mjs"].every((f) => /hard-deny list/.test(String(hardDenyReason(f)))));
  ok("ruling 89: the lineage worker env, B1's operator-only list and its test, the governance reader, the operator's commands, the passphrase drop and the contract definitions denied by name", ["rsi/components/lineage-execution.mjs", "rsi/runtime/operator-only-env.json", "rsi/runtime/harden-process.test.mjs", "rsi/components/policy-governance.mjs", "rsi/components/policy-governance-operator.mjs", "rsi/components/policy-governance-secrets.mjs", "rsi/components/source-contract-definitions.mjs"].every((f) => /hard-deny list/.test(String(hardDenyReason(f)))));
  ok("ordinary component allowed (exists)", allowedExisting("rsi/components/delegate-discipline.mjs"));
  ok("ordinary runtime allowed (exists)", allowedExisting("rsi/runtime/compacting-solver.mjs"));
  ok("omega runtime denied", isHardDeniedSourceFile("rsi/runtime/omega-org.mjs"));
  ok("host tool boundary denied", isHardDeniedSourceFile("rsi/runtime/basic-tools.mjs"));
  ok("candidate readiness denied", isHardDeniedSourceFile("rsi/components/candidate-oracle-readiness.mjs"));
  ok("batch filter returns only denied", JSON.stringify(hardDeniedSourceFiles(["rsi/components/delegate-discipline.mjs", "rsi/runtime/swe-adapter.mjs"])) === JSON.stringify(["rsi/runtime/swe-adapter.mjs"]));
  // rsi/runtime/omega-org/ is default-deny (C3 option A)
  ok("runner module: GAIA/finance grader denied", isHardDeniedSourceFile("rsi/runtime/omega-org/benchmark-graders.mjs"));
  ok("runner module: oracle router denied", isHardDeniedSourceFile("rsi/runtime/omega-org/oracle-router.mjs"));
  ok("runner module: verifier denied", isHardDeniedSourceFile("rsi/runtime/omega-org/verifier-runtime.mjs"));
  ok("runner module: candidate gating denied", isHardDeniedSourceFile("rsi/runtime/omega-org/candidate-gating-runtime.mjs"));
  ok("runner module: promotion gate (evolution-runtime) denied", isHardDeniedSourceFile("rsi/runtime/omega-org/evolution-runtime.mjs"));
  ok("runner module: an unlisted new file is denied", isHardDeniedSourceFile("rsi/runtime/omega-org/new-helper.mjs"));
  ok("runner module: the listed module is allowed (exists)", allowedExisting("rsi/runtime/omega-org/society-genome-runtime.mjs"));
  ok("runner module: the listed name in another letter case is denied", isHardDeniedSourceFile("rsi/runtime/Omega-Org/society-genome-runtime.mjs"));
  ok("runner module: the listed name in a subdirectory is denied", isHardDeniedSourceFile("rsi/runtime/omega-org/sub/society-genome-runtime.mjs"));
  ok("runner module: the listed name after a doubled slash is denied", isHardDeniedSourceFile("rsi/runtime/omega-org//society-genome-runtime.mjs"));
  ok("runner module: the listed name under another omega-org directory is denied", isHardDeniedSourceFile("rsi/components/omega-org/society-genome-runtime.mjs"));
  ok("batch filter: listed module passes, grader is caught", JSON.stringify(hardDeniedSourceFiles(["rsi/runtime/omega-org/society-genome-runtime.mjs", "rsi/runtime/omega-org/benchmark-graders.mjs"])) === JSON.stringify(["rsi/runtime/omega-org/benchmark-graders.mjs"]));
  ok("every editable runner module has a written reason", Object.values(OMEGA_ORG_EDITABLE_MODULES).every((r) => typeof r === "string" && r.trim().length >= 40));
  ok("deny reasons name the rule", /default-deny/.test(String(hardDenyReason("rsi/runtime/omega-org/benchmark-graders.mjs"))) && /hard-deny list/.test(String(hardDenyReason("rsi/runtime/omega-org.mjs"))) && hardDenyReason("rsi/runtime/omega-org/society-genome-runtime.mjs") === null);
  console.log("[source-path-firewall-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
