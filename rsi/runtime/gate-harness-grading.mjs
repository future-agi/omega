// gate-harness-grading - the promote gate's own grading of the SWE-bench and Terminal-Bench artifacts a canary lane's
// runner recorded (C3b 2b2). gate-grading.mjs calls it for the swe and tb2 records; the ARC, GAIA and finance records go to
// the grading service as before.
//
// WHO COMPUTES. harness-grading.mjs, started here from a blob-pinned checkout of the grading base commit (the same
// checkout as the grading service and the reference loader: git objects written into a fresh read-only temp directory,
// `node --frozen-intrinsics`, no NODE_* variable, a module hook that admits only HARNESS_GRADING_FILES at their pinned
// blob ids). It runs the verdict code the runner's adapters run (swe-verdict.mjs, tb2-verdict.mjs) on:
//   swe  the recorded patch, with the gate's own reference (the hidden test ids, the test files, the setup command) and
//        the checked copy of the official eval repo's run_scripts/ and dockerfiles/;
//   tb2  the recorded recreate script or patch (applied in a fresh container from the task image) or the recorded snapshot
//        image of a work container (a fresh container from that image id), with the test files of the gate's checked copy,
//        each matched against the sha256 its reference names before it is staged.
// The task image runs from the id the gate recorded before the lane (an image that changed or appeared during the lane is
// a named input change, gate-grading.mjs). A SWE image that was not present before the lane must be pulled again (no
// local image of that name is used). The snapshot images are removed once graded.
// The gate uses the results only when the grader's report names the pinned base, frozen intrinsics, and only manifest
// files at their blob ids (fail closed otherwise: nothing graded).

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GRADING_NODE_FLAGS, materializeGradingCheckout, removeGradingCheckout } from "./omega-org/grading-client.mjs";

export const GATE_HARNESS_GRADING_PROTOCOL = "omega-gate-harness-grading/v1";
export const HARNESS_GRADING_ENTRY = "rsi/runtime/harness-grading.mjs";
// The harness grader's whole import closure. Each is hard-denied by the source-path firewall.
export const HARNESS_GRADING_FILES = Object.freeze([
  HARNESS_GRADING_ENTRY,
  "rsi/runtime/swe-verdict.mjs",
  "rsi/runtime/swe-pro-driver.mjs",
  "rsi/runtime/tb2-verdict.mjs",
  "rsi/runtime/harness-tasks.mjs",
  "rsi/components/tb2-oom-policy.mjs",
  "rsi/components/tb2-verifier-process-hygiene.mjs",
]);
export const HARNESS_KINDS = Object.freeze(["swe", "tb2"]);
const RUNS = dirname(fileURLToPath(import.meta.url));

/** The docker image name a harness reference runs: TB2 the task image, SWE <user>/sweap-images:<tag>. */
export function harnessImageName(benchmark, reference, env = process.env) {
  if (!reference || !reference.image) return "";
  return benchmark === "swe" ? (env.SWE_DOCKERHUB_USER || "jefzda") + "/sweap-images:" + reference.image : String(reference.image);
}

/** The request the gate sends for a recorded harness artifact: the artifact from the record, everything else the gate's. */
export function harnessGateRequest(record, ref, { imagesBefore = null } = {}) {
  const answer = record && record.answer && typeof record.answer === "object" ? record.answer : null;
  const artifact = answer && answer.artifact && typeof answer.artifact === "object" ? answer.artifact : null;
  if (!artifact) return null;
  if (record.kind === "swe" && artifact.kind !== "patch") return null;
  if (record.kind === "tb2" && !["patch", "script", "image"].includes(artifact.kind)) return null;
  const name = harnessImageName(record.kind, ref.reference);
  const recorded = imagesBefore && Object.prototype.hasOwnProperty.call(imagesBefore, name) ? imagesBefore[name] : "";
  return {
    kind: record.kind, reference: ref.reference, location: ref.location || null, artifact,
    imageId: recorded, requirePull: record.kind === "swe" && !recorded,
  };
}

/** A task's verdict from the gate-graded swe/tb2 records: "pass" | "fail" | "ungraded" (an infra skip decides nothing). */
export function harnessTaskVerdict(benchmark, graded) {
  const decided = (Array.isArray(graded) ? graded : []).filter((g) => g.kind === benchmark && g.gate && typeof g.gate.ok === "boolean" && g.gate.skipped !== true);
  return decided.some((g) => g.gate.ok) ? "pass" : decided.length ? "fail" : "ungraded";
}

/** Do the runner's recorded reply and the gate's grade agree? null when either side could not grade. */
export function harnessRepliesAgree(runner, gate) {
  if (!runner || !gate || runner.unavailable || runner.error || runner.skipped || gate.error || gate.referenceMissing || gate.skipped) return null;
  return runner.ok === gate.ok;
}

/** What a harness grade said, for the gate's record and the cross-check. */
export function harnessGradeSummary(result) {
  if (!result || typeof result !== "object") return { error: "no result" };
  return result.skipped ? { ok: false, skipped: true, infra: result.infra === true } : { ok: result.ok === true, skipped: false };
}

function harnessProblems(info, { commit, manifest }) {
  const problems = [];
  if (!info || info.base !== commit) problems.push("base " + (info && info.base) + " is not " + commit);
  if (!info || info.frozenIntrinsicsFlag !== true || info.intrinsicsFrozen !== true) problems.push("intrinsics are not frozen");
  const modules = info && Array.isArray(info.modules) ? info.modules : [];
  for (const m of modules) if (!m || !Object.prototype.hasOwnProperty.call(manifest, m.path) || manifest[m.path] !== m.blob) problems.push("unexpected module " + (m && m.path));
  if (!modules.some((m) => m && m.path === HARNESS_GRADING_ENTRY)) problems.push("the entry is not in the module list");
  return problems;
}

/**
 * Run the harness grader once, synchronously, from the pinned base `commit` (in `gitDir`), on `requests` ([{ id, kind,
 * reference, location, artifact, imageId, requirePull }]) with the lane's environment minus NODE_*. settings: { proRepo,
 * python, removeImages }. Returns { ok, reason, commit, harness, results: Map(id -> { ok, result | error }) }.
 */
export function runHarnessGradingSync({ commit, gitDir, requests = [], env = process.env, settings = {}, checkoutRoot = tmpdir(), timeoutMs = 6 * 3600 * 1000 } = {}) {
  const results = new Map();
  if (!/^[0-9a-f]{7,64}$/i.test(String(commit || "")) || !gitDir) return { ok: false, reason: "no pinned grading base", commit: commit || null, harness: null, results };
  const full = String(spawnSync("git", ["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", commit + "^{commit}"], { encoding: "utf8", timeout: 30000 }).stdout || "").trim();
  if (!full) return { ok: false, reason: "grading base " + commit + " is not in " + gitDir, commit, harness: null, results };
  const checkout = materializeGradingCheckout({ commit: full, gitDir, root: checkoutRoot || tmpdir(), files: HARNESS_GRADING_FILES, what: "the gate's harness grader" });
  if (!checkout.ok) return { ok: false, reason: checkout.reason, commit: full, harness: null, results };
  // The SWE driver bind-mounts its workspace into the eval container, so it lives where the runner's does (colima mounts
  // the home directory, not the temp directory): a fresh directory under SWE_EVAL_DIR, else this tree's .swe-pro-eval.
  let evalDir = "";
  try {
    const evalRoot = resolve(env.SWE_EVAL_DIR || resolve(RUNS, ".swe-pro-eval"));
    mkdirSync(evalRoot, { recursive: true });
    evalDir = mkdtempSync(join(evalRoot, "gate-"));
    const childEnv = Object.fromEntries(Object.entries(env || {}).filter(([key]) => !/^NODE_/.test(key)));
    const res = spawnSync(process.execPath, [...GRADING_NODE_FLAGS, join(checkout.dir, HARNESS_GRADING_ENTRY), "--base", full, "--manifest", JSON.stringify(checkout.manifest)], {
      env: childEnv, input: JSON.stringify({ requests, settings: { ...settings, evalDir } }), encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 << 20, cwd: checkout.dir,
    });
    let out = null;
    try { out = JSON.parse(String(res.stdout || "").trim().split("\n").pop() || ""); } catch {}
    const info = out && out.harness;
    const problems = out && Array.isArray(out.results) ? harnessProblems(info, { commit: full, manifest: checkout.manifest }) : [];
    const harness = info ? { base: info.base, node: info.node, intrinsicsFrozen: !!(info.frozenIntrinsicsFlag && info.intrinsicsFrozen), modules: (info.modules || []).map((m) => ({ path: m.path, blob: m.blob })), builtins: info.builtins || [] } : null;
    if (!out || !Array.isArray(out.results) || problems.length) {
      const why = problems.length ? "the harness grader is not the pinned grader: " + problems.join("; ")
        : res.error ? String(res.error.message || res.error) : "exit " + (res.signal || res.status) + " " + String(res.stderr || "").trim().slice(-300);
      return { ok: false, reason: why, commit: full, harness, results };
    }
    for (const r of out.results) if (r && r.id != null) results.set(r.id, r);
    return { ok: true, reason: "", commit: full, harness, results };
  } finally {
    removeGradingCheckout(checkout.dir);
    if (evalDir) rmSync(evalDir, { recursive: true, force: true });
  }
}
