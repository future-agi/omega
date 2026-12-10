#!/usr/bin/env node
// check-rsi-firewall - the CI check for the RSI source-path firewall (`pnpm check:rsi-firewall`).
//
// The firewall (rsi/components/source-path-firewall.mjs) decides which files a self-edit proposal may touch. This
// check fails (exit 1) when:
//   1. the firewall's own selftest or the constitution-gate selftest (rsi/runtime/rsi-git-matrix.mjs) fails;
//   2. the matrix classifier (classifyTouchedFiles, used at proposal) and the firewall (hardDeniedSourceFiles, used at
//      autopilot selection and the promote gate) disagree about any file under rsi/, or about a new unlisted file
//      in rsi/runtime/omega-org/;
//   3. a file in rsi/runtime/omega-org/ that is not on the editable list is not hard-denied;
//   4. an editable runner-module entry has no written reason, is not a plain .mjs file name, or names a file that is
//      not in rsi/runtime/omega-org/;
//   5. an editable entry is a grading, gating, oracle, verifier, promotion, ledger, firewall or host-capability module:
//      the registry below names them, and a name pattern catches new ones. The registry lives here, outside rsi/ (so
//      no self-edit can reach it) and outside the firewall file (so one edit cannot list a grader and drop the rule
//      that forbids it);
//   6. a loop hint table (matrix-feedback-loop, matrix-mission-policy, society-mutation-queue), the hints those
//      components build, or a mutable organ in the organ catalog names a file the firewall hard-denies.
// No model, no network, no writes; Node 22, no install. Every rule has a case in scripts/check-rsi-firewall.test.mjs.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER_DIR = "rsi/runtime/omega-org/";

// Modules of rsi/runtime/omega-org/ that must never be on the firewall's editable list, by job (reviewed 2026-10-22).
export const NEVER_EDITABLE_RUNNER_MODULES = Object.freeze({
  grading: [
    "benchmark-graders.mjs", "candidate-memory-runtime.mjs",
    // C3b step 2a: the grade decisions the grading service runs, and the runner's way to it.
    "oracle-verdicts.mjs", "finance-verdict.mjs", "finance-figures.mjs", "grading-client.mjs", "task-reference.mjs",
  ],
  gating: [
    "candidate-gating-runtime.mjs", "arc-preflight-runtime.mjs", "candidate-runtime.mjs", "candidate-postprocess-runtime.mjs",
    "worker-tool-wrappers.mjs", "specialist-runtime.mjs", "plateau-detector-runtime.mjs", "failure-distillation-runtime.mjs",
    "tool-library-runtime.mjs",
  ],
  oracle: ["oracle-router.mjs", "post-oracle-runtime.mjs", "candidate-artifacts.mjs", "swe-candidate-runtime.mjs", "delegate-artifact-runtime.mjs"],
  verifier: ["verifier-runtime.mjs", "triangulation-runtime.mjs", "producer-proof-runtime.mjs", "task-runtime.mjs", "cell-committee-runtime.mjs"],
  promotion: ["evolution-runtime.mjs", "runtime-selftests.mjs", "fleet-loop.mjs", "matrix-governance-runtime.mjs", "matrix-member-tools.mjs", "worker-runtime.mjs"],
  ledger: [
    "post-oracle-runtime.mjs", "member-reliability-runtime.mjs", "mesh-persistence.mjs", "json-store.mjs", "fleet-queue-runtime.mjs",
    "lineage-worker-runtime.mjs", "consciousness-runtime.mjs",
  ],
  // C3b 2a follow-up: runner-intrinsics freezes the intrinsic prototypes before any editable module is evaluated.
  firewall: ["runtime-security-policy.mjs", "runner-intrinsics.mjs"],
  "host capability": ["worker-tools.mjs", "arc-python-runtime.mjs", "provider-runtime.mjs"],
});
// A name word that says what the module does (words split on - _ .): a new file named like this can never be listed.
export const NEVER_EDITABLE_NAME_WORD = /^(?:grad(?:e|es|er|ers|ing)|gat(?:e|es|ing)|oracles?|verif\w*|promot\w*|ledgers?|firewalls?|certif\w*|triangulat\w*|proofs?|admission|selftests?|security|judges?|scor(?:e|es|ing)|rewards?|fitness|gold|answers?)$/i;
export function namedLikeForbiddenModule(name = "") {
  return String(name).split(/[-_.]/).some((word) => NEVER_EDITABLE_NAME_WORD.test(word));
}
// Strategy modules that stay denied because each also holds a guard (listed so the report can tell them from new files).
export const DENIED_STRATEGY_WITH_GUARD = Object.freeze([
  "worker-prompt.mjs", "decomposition-runtime.mjs", "society-mesh-runtime.mjs", "delegate-runtime.mjs", "worker-result-runtime.mjs", "arc-candidates.mjs",
]);
export const MIN_REASON_CHARS = 40;

/** rsi/ files to cross-check, repo-relative; skips live stores and dependencies. */
export function listRsiFiles(repoRoot = ROOT) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "omega-brain" || name === ".git" || name === "__pycache__") continue;
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (/\.(mjs|js|cjs|json)$/.test(name)) out.push(relative(repoRoot, abs).split("\\").join("/"));
    }
  };
  if (existsSync(resolve(repoRoot, "rsi"))) walk(resolve(repoRoot, "rsi"));
  return out.sort();
}

/**
 * The pure part of the check. Every input is injectable so the test can feed a bad allowlist, a disagreeing classifier
 * or a denied hint. Returns { ok, failures, notes }.
 */
export function inspectRsiFirewall({
  editable = {},
  runnerModules = [],
  rsiFiles = [],
  isDenied,
  classify,
  hintSources = {},
  mutableOrganFiles = [],
} = {}) {
  const failures = [];
  const notes = [];
  const forbidden = new Map();
  for (const [category, names] of Object.entries(NEVER_EDITABLE_RUNNER_MODULES)) {
    for (const name of names) forbidden.set(name, [...(forbidden.get(name) || []), category]);
  }
  const editableNames = Object.keys(editable || {});

  // 4 + 5: the editable list
  for (const name of editableNames) {
    const reason = editable[name];
    if (typeof reason !== "string" || reason.trim().length < MIN_REASON_CHARS) {
      failures.push("editable runner module " + name + " has no written reason (need at least " + MIN_REASON_CHARS + " characters)");
    }
    if (!/^[A-Za-z0-9._-]+\.mjs$/.test(name)) failures.push("editable runner module entry " + JSON.stringify(name) + " is not a plain .mjs file name");
    else if (!runnerModules.includes(name)) failures.push("editable runner module " + name + " is not a file in " + RUNNER_DIR);
    if (forbidden.has(name)) failures.push("editable runner module " + name + " is a " + forbidden.get(name).join("/") + " module and may never be editable");
    else if (namedLikeForbiddenModule(name)) failures.push("editable runner module " + name + " is named like a grading, gating, oracle, verifier, promotion, ledger or firewall module");
  }

  // 3: default deny over the directory
  for (const name of runnerModules) {
    const file = RUNNER_DIR + name;
    const listed = editableNames.includes(name);
    const denied = isDenied(file);
    if (!listed && !denied) failures.push(file + " is not on the editable list but the firewall lets it through");
    if (!listed && !forbidden.has(name) && !DENIED_STRATEGY_WITH_GUARD.includes(name)) notes.push(file + " is denied by default and not yet reviewed");
  }

  // 2: classifier and firewall agree, on every rsi/ file and on synthetic edge paths
  const probes = [
    ...rsiFiles,
    RUNNER_DIR + "unreviewed-new-module.mjs",
    RUNNER_DIR + "sub/" + (editableNames[0] || "x.mjs"),
    "rsi/runtime/Omega-Org/" + (editableNames[0] || "x.mjs"),
  ];
  let disagreements = 0;
  for (const file of probes) {
    const classifierDenies = classify([file]).decision === "hard-deny";
    const firewallDenies = isDenied(file);
    if (classifierDenies !== firewallDenies) {
      disagreements++;
      if (disagreements <= 20) failures.push("classifier and firewall disagree on " + file + ": classifier " + (classifierDenies ? "hard-denies" : "allows") + " it, firewall " + (firewallDenies ? "denies" : "allows") + " it");
    }
  }
  if (disagreements > 20) failures.push("... and " + (disagreements - 20) + " more disagreements");
  if (!probes.some((f) => f.startsWith(RUNNER_DIR) && isDenied(f))) failures.push("no file under " + RUNNER_DIR + " is denied: the directory rule is missing");

  // 6: hints and mutable organs never name a denied file
  for (const [source, files] of Object.entries(hintSources || {})) {
    const denied = [...new Set((files || []).filter((f) => isDenied(f)))];
    if (denied.length) failures.push(source + " names hard-denied file(s): " + denied.join(", "));
  }
  for (const { id, file } of mutableOrganFiles) {
    if (isDenied(file)) failures.push("organ catalog marks " + id + " mutable, but the firewall hard-denies " + file);
  }
  return { ok: failures.length === 0, failures, notes, checked: { probes: probes.length, editable: editableNames.length, runnerModules: runnerModules.length } };
}

/** Run one selftest command in its own process; returns { ok, output }. */
export function runSelftest(args, { cwd = ROOT, env = process.env } = {}) {
  const clean = { ...env };
  // The selftests must read no live state: no context, brain, live-repo or core-root override.
  for (const key of ["OMEGA_CTX", "OMEGA_BRAIN_DIR", "OMEGA_LIVE_REPO", "OMEGA_CORE_ROOT"]) delete clean[key];
  try {
    const output = execFileSync(process.execPath, args, { cwd, env: clean, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
    return { ok: true, output };
  } catch (e) {
    return { ok: false, output: String((e && e.stdout) || "") + String((e && e.stderr) || (e && e.message) || "") };
  }
}

async function loadInputs(repoRoot) {
  const load = (rel) => import(pathToFileURL(resolve(repoRoot, rel)).href);
  const firewall = await load("rsi/components/source-path-firewall.mjs");
  const matrix = await load("rsi/runtime/rsi-git-matrix.mjs");
  const feedback = await load("rsi/components/matrix-feedback-loop.mjs");
  const mission = await load("rsi/components/matrix-mission-policy.mjs");
  const mutations = await load("rsi/components/society-mutation-queue.mjs");
  const catalog = await load("rsi/components/organ-catalog.mjs");
  const runnerDir = resolve(repoRoot, RUNNER_DIR);
  const runnerModules = existsSync(runnerDir) ? readdirSync(runnerDir).filter((n) => n.endsWith(".mjs")).sort() : [];
  const allOrgans = [...new Set([
    ...Object.keys(feedback.MATRIX_FEEDBACK_ORGAN_FILE_HINTS || {}),
    ...Object.keys(mission.ORGAN_FILE_HINTS || {}),
    ...catalog.BASE_SOCIETY_ORGAN_CATALOG.map((o) => o.id),
    "omega-org", "runtime", "basic-tools", "tb2-adapter", "swe-adapter", "acceptance-gate",
  ])];
  const allActions = ["source-patch-if-loop-gap", "create-feedback-goal", "source-patch-if-runtime-gap", "runtime-policy-update", "forge-new-tool", "forge-new-organ"];
  const builtFeedback = feedback.matrixFeedbackActuationPolicy({ classification: { needsSourcePatch: true, targetOrgans: allOrgans, actions: allActions } }).fileHints;
  const builtMission = mission.matrixMissionGoalActuationPolicy({ actuationPolicy: { requiresSourceAttempt: true, targetOrgans: allOrgans } }).fileHints;
  const organs = [...catalog.BASE_SOCIETY_ORGAN_CATALOG, ...Object.values(catalog.PROFILE_ORGAN_CATALOG || {}).flat()];
  return {
    editable: firewall.OMEGA_ORG_EDITABLE_MODULES,
    runnerModules,
    rsiFiles: listRsiFiles(repoRoot),
    isDenied: (file) => firewall.isHardDeniedSourceFile(file),
    classify: (files) => matrix.classifyTouchedFiles(files),
    hintSources: {
      "matrix-feedback-loop organ hint table": Object.values(feedback.MATRIX_FEEDBACK_ORGAN_FILE_HINTS || {}),
      "matrix-feedback-loop built hints (every organ and action)": builtFeedback,
      "matrix-mission-policy organ hint table": Object.values(mission.ORGAN_FILE_HINTS || {}).flat(),
      "matrix-mission-policy built hints (every organ)": builtMission,
      "society-mutation-queue hint table": Object.values(mutations.SOCIETY_MUTATION_FILE_HINTS || {}).flat(),
    },
    mutableOrganFiles: organs.filter((o) => o && o.mutable).map((o) => ({ id: o.id, file: catalog.organComponentPath(o.component) })),
  };
}

export async function checkRsiFirewall({ repoRoot = ROOT, log = console.log } = {}) {
  const failures = [];
  for (const args of [["rsi/components/source-path-firewall.mjs", "--selftest"], ["rsi/runtime/rsi-git-matrix.mjs", "constitution-gate-selftest"]]) {
    const run = runSelftest(args, { cwd: repoRoot });
    const summary = run.output.split("\n").find((line) => /\d+ pass \/ \d+ fail/.test(line)) || run.output.trim().split("\n").slice(-1)[0] || "";
    log("[check-rsi-firewall] node " + args.join(" ") + ": " + summary.trim());
    if (!run.ok) {
      failures.push("node " + args.join(" ") + " failed");
      for (const line of run.output.split("\n").filter((l) => /FAIL|✗/.test(l))) log("  " + line.trim());
    }
  }
  let inspected = { ok: false, failures: ["inputs did not load"], notes: [], checked: {} };
  try {
    inspected = inspectRsiFirewall(await loadInputs(repoRoot));
  } catch (e) {
    inspected.failures = ["inputs did not load: " + String((e && e.message) || e)];
  }
  failures.push(...inspected.failures);
  log("[check-rsi-firewall] classifier/firewall agreement on " + (inspected.checked.probes || 0) + " paths; " +
    (inspected.checked.editable || 0) + " editable of " + (inspected.checked.runnerModules || 0) + " runner modules");
  for (const note of inspected.notes) log("  note: " + note);
  for (const failure of failures) log("  FAIL " + failure);
  log("[check-rsi-firewall] " + (failures.length ? "FAIL (" + failures.length + ")" : "ok"));
  return { ok: failures.length === 0, failures, notes: inspected.notes };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await checkRsiFirewall();
  process.exitCode = result.ok ? 0 : 1;
}
