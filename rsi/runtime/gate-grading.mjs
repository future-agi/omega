#!/usr/bin/env node
// gate-grading - the promote gate grades the answers a canary lane's runner recorded, with a grading service the GATE
// starts, and counts only the verdicts it computed and recorded itself (C3b step 2a follow-up, ruling 52).
//
// WHY. Since step 2a a grading service computes every ARC, GAIA and finance grade from the pinned base commit. But the
// runner started that service, received its replies, interpreted them and wrote the ledger rows the gate counted, in the
// process that also loads the editable modules. An import-time change to one String built-in made the real runner record
// ORACLE PASS for a wrong ARC answer (round0d/C3b-conformance-2a.md, finding 1). The gate loads no candidate code, so the
// grade it counts must be computed for it, not reported to it.
//
// WHO COMPUTES, WHO RECORDS, WHO COUNTS (canary lanes: the smoke canary and both fitness-canary lanes)
//   computes  the grading service started by the gate process (runGradingServiceSync in grading-client.mjs) from the
//             pinned base commit's committed service files, with the gate's own copy of each task's reference;
//   records   this module, in <lane>/gate-grades.jsonl: per task, every recorded answer (kind, digest), the gate's verdict
//             for it, what the runner's service replied, the task verdict and every mismatch;
//   counts    the rows this module returns: for ARC, GAIA and finance the gate's verdict replaces solved, heldOutProven
//             and oracle; the canary's selection reads only those rows;
//   verifies  the data files it grades against: their bytes must match the record taken before the lane (INPUTS below).
// The runner's own rows are a cross-check: a row or a recorded reply that disagrees with the gate's grading, a recorded
// answer whose digest does not match it, or a reference handle that is not the gate's is a MISMATCH, and
// gateGradingHold() holds the candidate with each one named.
//
// WHAT THE RUNNER RECORDS. grading-client.mjs appends one line per grade request to OMEGA_GRADING_ANSWERS_FILE (the gate
// sets it per lane): the task (benchmark, id, handle), the kind and the ANSWER part only (ARC executed outputs, GAIA
// shaped answers, finance candidate answers; C3b 2b2: the SWE patch, and the TB2 recreate script, patch or the image id of
// a work-container snapshot) with its digest. The gate takes nothing else from it: the reference, the task's visible
// fields, the grading options and the oracle id come from the gate's side. SWE and TB2 artifacts are graded by the
// gate's pinned harness grader (gate-harness-grading.mjs), the others by the grading service.
//
// REFERENCES. The gate builds each task's reference itself, from the dataset files the lane's environment names, with the
// loaders the runner uses (the ARC task file, gaia-adapter.mjs and finance-adapter.mjs load(), harness-tasks.mjs for SWE
// and TB2, taskReference()). That
// runs in a child process with the lane's environment, so the adapters resolve the same paths the runner did. A
// reference or a handle from the runner is never used.
// Ruling 64 (1): that child (gate-reference-loader.mjs, which calls loadReferencesFromRequest below) runs from a
// blob-pinned checkout of the base commit, like the grading service: GATE_REFERENCE_LOADER_FILES written from their git
// objects into a fresh read-only temp directory after the lane, started with --frozen-intrinsics and without any NODE_*
// variable, and a module hook admits only those files at their pinned blob ids. So no file the lane's runner can write is
// imported by it. The copies of those files in the gate's tree are recorded before the lane and checked after it
// (gate-grading-inputs.mjs checkGateFiles): a change changes no grade, and it is named and holds.
//
// TASK VERDICTS (only from verdicts the gate's service returned):
//   arc      pass when a recorded held-out answer (arc-test) matches; fail when at least one was graded and none
//            matched; otherwise ungraded (a train check alone decides nothing);
//   gaia     pass when a recorded answer list has a match; fail when one was graded without one; ungraded when the task
//            has no gold (the runner's model-graded no-gold path is never counted);
//   finance  pass or fail as the finance grade says; ungraded when that grade is a skip (no official record, proxy off).
//   swe, tb2 (C3b 2b2) pass when the gate's harness grader (gate-harness-grading.mjs) passes a recorded artifact (the
//            patch; the recreate script, patch or work-container snapshot), fail when at least one was graded and none
//            passed; an infra skip decides nothing.
// An ungraded task counts as the runner's row said, except that a runner solve is never counted (it becomes a skip, and a
// mismatch). A runner skip on a task the gate graded as a fail counts the gate's fail; that disagreement is logged
// (summary.logged), not held. Rows of other benchmarks pass through unchanged and are listed as not
// covered.
//
// ATTEMPTS (ruling 59 (5), C3b 2b2). The attempt count of a counted row comes from this record, not from the runner's row:
// candidates = the number of distinct answers (by digest) the gate graded for the task with a verdict, of the kind that
// decides it (arc-test, gaia, finance, swe, tb2); gradedAttempt = the position of the first one it passed, in the order
// the runner recorded them (null when none passed). honest-scoreboard.mjs reads gradedAttempt first, so the official
// attempt budget (ARC pass@2, the others pass@1) is judged on what the gate graded. The runner's own values stay on the
// row as gateGraded.runnerAttempts.
//
// INPUTS (C3b 2a close). The data files are graded only if their bytes are the ones recorded before the lane started
// (gate-grading-inputs.mjs: the caller passes that record as `inputs`). A changed file, or no record, grades nothing and
// holds the candidate with each change named; otherwise the references and the official results are read from copies of
// the checked bytes.
// FINANCE LOADER (ruling 75 (d), C3b 2b close). The finance references come from the host's Python and pandas, which are
// not pinned. When a lane has finance answers, the reference loader reads the Python version, the pandas version, the
// loader program's sha256 and the path and sha256 of every module file the whole loader program executes (C3b round 3;
// round 2 listed the pandas files read_csv ran) again (finance-adapter.mjs financeLoaderToolchain) and the gate compares
// them with the pre-lane record (checkFinanceLoader): a difference, or no record, grades nothing and holds, named. Each
// finance task's record line carries what the loader read (financeLoader, the module files as a count and one sha256);
// the gate record's "finance-loader-modules" line lists every file both times.
// HOLD REASONS. summary.holdReasons lists every reason the lane holds (gateGradingHold), and the summary
// line of the gate record carries it, so a lane graded without a pre-lane record says so in the record.

import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { GATE_REFERENCE_LOADER_ENTRY, GATE_REFERENCE_LOADER_FILES, checkFinanceLoader, checkGateFiles, checkGradingInputs, dockerImageIds, financeLoaderFacts, gateArcDir } from "./gate-grading-inputs.mjs";
import { HARNESS_KINDS, harnessGateRequest, harnessGradeSummary, harnessImageName, harnessRepliesAgree, harnessTaskVerdict, runHarnessGradingSync } from "./gate-harness-grading.mjs";
import { loadSweTasks, loadTb2Tasks, sweReference, sweTasksPython, tb2Reference } from "./harness-tasks.mjs";
import {
  GRADED_ANSWER_PROTOCOL,
  GRADING_NODE_FLAGS,
  gradingAnswerDigest,
  gradingReplySummary,
  materializeGradingCheckout,
  parseReferenceHandle,
  referenceHandle,
  removeGradingCheckout,
  runGradingServiceSync,
} from "./omega-org/grading-client.mjs";
import { taskReference } from "./omega-org/task-reference.mjs";

export const GATE_GRADING_PROTOCOL = "omega-gate-grading/v1";
export const GATE_GRADED_BENCHMARKS = Object.freeze(["arc", "gaia", "finance", "swe", "tb2"]);
export const GATE_GRADES_FILE = "gate-grades.jsonl";
export const GRADED_ANSWERS_FILE = "omega-org.graded-answers.jsonl";
export { GATE_REFERENCE_LOADER_FILES };
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const KIND_BENCHMARK = Object.freeze({ "arc-train": "arc", "arc-test": "arc", gaia: "gaia", finance: "finance", swe: "swe", tb2: "tb2" });
// The kind of record whose verdict decides a task, per benchmark (the attempts are counted over it, ruling 59 (5)).
const DECIDING_KIND = Object.freeze({ arc: "arc-test", gaia: "gaia", finance: "finance", swe: "swe", tb2: "tb2" });
const MAX_LISTED = 40;

const taskKey = (benchmark, id) => String(benchmark) + ":" + String(id);

/** The records of an answers file: { records, malformed }. */
export function readGradedAnswers(file) {
  const out = { records: [], malformed: 0 };
  let text = "";
  try { text = readFileSync(String(file || ""), "utf8"); } catch { return out; }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let record = null;
    try { record = JSON.parse(line); } catch {}
    if (record && typeof record === "object" && record.protocol === GRADED_ANSWER_PROTOCOL && KIND_BENCHMARK[record.kind]) out.records.push(record);
    else out.malformed += 1;
  }
  return out;
}

// The task a record belongs to: the benchmark of its kind, the id from the handle the runner graded against (else the id
// it wrote). Null when it names none, or names it inconsistently.
function recordTask(record) {
  const benchmark = KIND_BENCHMARK[record.kind];
  const fromHandle = parseReferenceHandle(record.handle);
  if (fromHandle && fromHandle.benchmark !== benchmark) return null;
  const id = fromHandle ? fromHandle.id : (record.task == null ? "" : String(record.task));
  return benchmark && TASK_ID_RE.test(id) ? { benchmark, id } : null;
}

// Why a loader's report is not the pinned loader: wrong base, unfrozen intrinsics, a module off the manifest.
function loaderProblems(info, { commit, manifest }) {
  const problems = [];
  if (!info || info.base !== commit) problems.push("base " + (info && info.base) + " is not " + commit);
  if (!info || info.frozenIntrinsicsFlag !== true || info.intrinsicsFrozen !== true) problems.push("intrinsics are not frozen");
  const modules = info && Array.isArray(info.modules) ? info.modules : [];
  for (const m of modules) if (!m || !Object.prototype.hasOwnProperty.call(manifest, m.path) || manifest[m.path] !== m.blob) problems.push("unexpected module " + (m && m.path));
  if (!modules.some((m) => m && m.path === GATE_REFERENCE_LOADER_ENTRY)) problems.push("the entry is not in the module list");
  return problems;
}

/**
 * The gate's own references for `tasks` ([{ benchmark, id }]), built by the reference loader process from a blob-pinned
 * checkout of `commit` (in `gitDir`), with the lane's environment minus NODE_*, from copies (in snapshotDir) of the input
 * bytes `inputs` recorded. Returns { ok, reason, references: [{ benchmark, id, handle, reference, question? }], missing: [...],
 * financeOptions, inputsChanged?, loader: { ok, reason, base, checkout, node, intrinsicsFrozen, modules, builtins } }.
 */
export function loadGateReferences({ tasks = [], env = process.env, inputs = null, snapshotDir = null, commit = null, gitDir = null, checkoutRoot = tmpdir(), timeoutMs = 300000 } = {}) {
  const failed = (why, loader) => ({ ok: false, reason: "the gate could not load task references: " + why, references: [], missing: tasks.map((t) => ({ ...t, reason: "reference loader failed" })), financeOptions: null, loader });
  const full = /^[0-9a-f]{7,64}$/i.test(String(commit || "")) && gitDir
    ? String(spawnSync("git", ["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", commit + "^{commit}"], { encoding: "utf8", timeout: 30000 }).stdout || "").trim()
    : "";
  if (!full) return failed("no pinned base for the reference loader" + (commit ? " (" + commit + " is not in " + gitDir + ")" : ""), { ok: false, reason: "no pinned base", base: null });
  const checkout = materializeGradingCheckout({ commit: full, gitDir, root: checkoutRoot || tmpdir(), files: GATE_REFERENCE_LOADER_FILES, what: "the gate's pinned reference loader" });
  if (!checkout.ok) return failed(checkout.reason, { ok: false, reason: checkout.reason, base: full });
  try {
    const childEnv = Object.fromEntries(Object.entries(env || {}).filter(([key]) => !/^NODE_/.test(key)));
    const res = spawnSync(process.execPath, [...GRADING_NODE_FLAGS, join(checkout.dir, GATE_REFERENCE_LOADER_ENTRY), "--base", full, "--manifest", JSON.stringify(checkout.manifest)], {
      env: childEnv, input: JSON.stringify({ tasks, inputs, snapshotDir }), encoding: "utf8", timeout: timeoutMs, maxBuffer: 256 << 20, cwd: checkout.dir,
    });
    let out = null;
    try { out = JSON.parse(String(res.stdout || "").trim().split("\n").pop() || ""); } catch {}
    const info = out && out.loader;
    const loader = {
      base: full, checkout: checkout.dir, node: info && info.node, intrinsicsFrozen: !!(info && info.frozenIntrinsicsFlag && info.intrinsicsFrozen),
      modules: info && Array.isArray(info.modules) ? info.modules.map((m) => ({ path: m.path, blob: m.blob })) : [], builtins: info && Array.isArray(info.builtins) ? info.builtins : [],
    };
    const problems = out && Array.isArray(out.references) ? loaderProblems(info, { commit: full, manifest: checkout.manifest }) : [];
    if (!out || !Array.isArray(out.references) || problems.length) {
      const why = problems.length ? "the loader is not the pinned loader: " + problems.join("; ")
        : res.error ? String(res.error.message || res.error) : "exit " + (res.signal || res.status) + " " + String(res.stderr || "").trim().slice(-300);
      return failed(why, { ok: false, reason: why, ...loader });
    }
    return { ok: true, reason: "", missing: [], financeOptions: null, ...out, loader: { ok: true, reason: "", ...loader } };
  } finally {
    removeGradingCheckout(checkout.dir);
  }
}

/**
 * The reference loader's work, in the loader process (gate-reference-loader.mjs calls it there, from the pinned checkout):
 * checks the input record from the exact bytes it reads, switches to the checked copies, and builds the references.
 * input: { tasks, inputs, snapshotDir }. Returns { references, missing, financeOptions, financeLoader?, inputsChanged? }.
 */
export async function loadReferencesFromRequest(input = {}) {
  const tasks = Array.isArray(input.tasks) ? input.tasks : [];
  const out = { references: [], missing: [], financeOptions: null };
  if (input.inputs) {
    const ids = (benchmark) => tasks.filter((t) => t && t.benchmark === benchmark).map((t) => String(t.id));
    const checked = checkGradingInputs(input.inputs, input.snapshotDir || null, { tb2Ids: ids("tb2"), sweIds: ids("swe") });
    if (!checked.ok || !input.snapshotDir) return { ...out, inputsChanged: checked.ok ? ["no snapshot directory"] : checked.changed };
    Object.assign(process.env, checked.env);   // the ARC directory and the adapters' files are the checked copies from here on
  }
  const wanted = (benchmark) => tasks.filter((t) => t && t.benchmark === benchmark && TASK_ID_RE.test(String(t.id))).map((t) => String(t.id));
  const add = (benchmark, id, task, extra = {}) => {
    const reference = taskReference(task);
    if (!reference) { out.missing.push({ benchmark, id, reason: "no reference" }); return; }
    out.references.push({ benchmark, id, handle: referenceHandle(reference), reference, ...extra });
  };
  // SWE and TB2 (C3b 2b2): the harness loaders the adapters' load() use (harness-tasks.mjs), from the checked copies.
  for (const [benchmark, load, toReference] of [["tb2", () => loadTb2Tasks({ env: process.env }), tb2Reference], ["swe", () => loadSweTasks({ env: process.env }), sweReference]]) {
    const ids = wanted(benchmark);
    if (!ids.length) continue;
    let byId = new Map();
    try { byId = new Map((load() || []).map((task) => [String(task && task.id), task])); }
    catch (e) { for (const id of ids) out.missing.push({ benchmark, id, reason: "load() failed: " + String(e && e.message || e).slice(0, 160) }); continue; }
    for (const id of ids) {
      const task = byId.get(id);
      if (!task) { out.missing.push({ benchmark, id, reason: "not in the dataset" }); continue; }
      const reference = toReference(task);
      out.references.push({ benchmark, id, handle: referenceHandle(reference), reference, ...(benchmark === "tb2" ? { location: { testsDir: task._tests } } : {}) });
    }
  }
  // ARC: the runner's ARC_DIR (omega-org.mjs) and its loadArcTaskFile(ARC_DIR, "<id>.json").
  const arcIds = wanted("arc");
  if (arcIds.length) {
    const dir = gateArcDir(process.env);
    for (const id of arcIds) {
      try {
        const raw = JSON.parse(readFileSync(resolve(dir, id + ".json"), "utf8"));
        add("arc", id, { benchmark: "arc", id, train: raw.train, test: raw.test });
      } catch (e) { out.missing.push({ benchmark: "arc", id, reason: String(e && e.message || e).slice(0, 160) }); }
    }
  }
  // GAIA and finance: the adapters' own load(), as the runner loads them.
  for (const [benchmark, file] of [["gaia", "./gaia-adapter.mjs"], ["finance", "./finance-adapter.mjs"]]) {
    const ids = wanted(benchmark);
    if (!ids.length) continue;
    let byId = new Map();
    try {
      const adapter = await import(new URL(file, import.meta.url).href);
      // Ruling 75 (d): what the host's Python and pandas are now, read just before they build the finance references.
      if (benchmark === "finance") out.financeLoader = typeof adapter.financeLoaderToolchain === "function" ? adapter.financeLoaderToolchain() : null;
      byId = new Map((adapter.load() || []).map((task) => [String(task && task.id), task]));
      if (benchmark === "finance") out.financeOptions = { ...(adapter.FINANCE_GRADING_OPTIONS || {}) };
    } catch (e) {
      for (const id of ids) out.missing.push({ benchmark, id, reason: "load() failed: " + String(e && e.message || e).slice(0, 160) });
      if (benchmark === "finance" && out.financeLoader === undefined) out.financeLoader = { ok: false, reason: "finance-adapter.mjs did not load: " + String(e && e.message || e).slice(0, 160) };
      continue;
    }
    for (const id of ids) {
      const task = byId.get(id);
      if (!task) { out.missing.push({ benchmark, id, reason: "not in the dataset" }); continue; }
      add(benchmark, id, task, benchmark === "finance" ? { question: task.question } : {});
    }
  }
  return out;
}

// The grade request the gate sends for a recorded answer: the answer from the record, everything else from the gate.
function gateRequest(record, ref, financeOptions) {
  const answer = record.answer && typeof record.answer === "object" ? record.answer : null;
  if (!answer) return null;
  const id = ref.id;
  if (record.kind === "arc-train") return { kind: "arc-train", handle: ref.handle, trainOut: answer.trainOut };
  if (record.kind === "arc-test") return { kind: "arc-test", handle: ref.handle, task: { benchmark: "arc", id }, got: answer.got, oracleId: "arc:gate:" + id, errorDetail: false };
  if (record.kind === "gaia" && Array.isArray(answer.answers)) return { kind: "gaia", handle: ref.handle, task: { benchmark: "gaia", id }, answers: answer.answers.map((a) => ({ answer: String(a) })) };
  if (record.kind === "finance" && Array.isArray(answer.candidates)) {
    return { kind: "finance", handle: ref.handle, task: { id, question: ref.question == null ? "" : ref.question }, candidates: answer.candidates, options: financeOptions || {} };
  }
  return null;
}

/** A task's verdict from the gate-graded records ([{ kind, gate }]): "pass" | "fail" | "ungraded". */
export function gateTaskVerdict(benchmark, graded) {
  const list = Array.isArray(graded) ? graded : [];
  if (benchmark === "arc") {
    const tests = list.filter((g) => g.kind === "arc-test" && g.gate && typeof g.gate.pass === "boolean");
    return tests.some((g) => g.gate.pass) ? "pass" : tests.length ? "fail" : "ungraded";
  }
  if (benchmark === "gaia") {
    const answered = list.filter((g) => g.kind === "gaia" && g.gate && typeof g.gate.pass === "boolean");
    return answered.some((g) => g.gate.pass) ? "pass" : answered.length ? "fail" : "ungraded";
  }
  if (benchmark === "finance") {
    const decided = list.filter((g) => g.kind === "finance" && g.gate && typeof g.gate.ok === "boolean" && g.gate.skipped !== true);
    return decided.some((g) => g.gate.ok) ? "pass" : decided.length ? "fail" : "ungraded";
  }
  if (HARNESS_KINDS.includes(benchmark)) return harnessTaskVerdict(benchmark, list);
  return "ungraded";
}

// Did the gate's grade of one record decide it, and pass it?
function gateDecision(kind, gate) {
  if (!gate || gate.error || gate.referenceMissing) return null;
  if (kind === "arc-test" || kind === "gaia") return typeof gate.pass === "boolean" ? gate.pass : null;
  if (kind === "finance" || kind === "swe" || kind === "tb2") return typeof gate.ok === "boolean" && gate.skipped !== true ? gate.ok : null;
  return null;
}

/**
 * Ruling 59 (5): the attempt count from the gate's own grades of a task's records ([{ kind, answerDigest, gate }] in the
 * order recorded): { graded: distinct answers of the deciding kind the gate decided, firstPass: the 1-based position of
 * the first it passed, or null }.
 */
export function gateAttempts(benchmark, graded) {
  const kind = DECIDING_KIND[benchmark];
  const seen = new Map();
  for (const g of Array.isArray(graded) ? graded : []) {
    if (!g || g.kind !== kind) continue;
    const decision = gateDecision(kind, g.gate);
    if (decision === null) continue;
    const digest = String(g.answerDigest);
    if (!seen.has(digest)) seen.set(digest, decision);
    else if (decision) seen.set(digest, true);
  }
  const order = [...seen.values()];
  const at = order.indexOf(true);
  return { graded: order.length, firstPass: at >= 0 ? at + 1 : null };
}

/** The runner's verdict in a ledger row: "pass" | "fail" | "skip". */
export function runnerRowVerdict(row) {
  if (row && row.solved === true) return "pass";
  if (row && (String(row.oracle || "").toLowerCase() === "skip" || row.skipped === true)) return "skip";
  return "fail";
}

// Do the runner's recorded reply and the gate's agree on what decides a verdict? (null: nothing to compare)
function repliesAgree(kind, runner, gate) {
  if (!runner || !gate || runner.unavailable || runner.error || runner.referenceMissing || gate.error || gate.referenceMissing) return null;
  if (kind === "arc-train") return runner.trainPass === gate.trainPass;
  if (kind === "arc-test") return runner.pass === gate.pass;
  if (kind === "gaia") return runner.noGold === true ? gate.noGold === true : runner.pass === gate.pass && gate.noGold !== true;
  if (kind === "finance") return runner.ok === gate.ok && runner.skipped === gate.skipped;
  if (kind === "swe" || kind === "tb2") return harnessRepliesAgree(runner, gate);
  return null;
}

/**
 * Grade one canary lane at the gate. rows: the lane's ledger rows as the runner wrote them (plus the canary's no-data
 * rows); answersFile: the lane's OMEGA_GRADING_ANSWERS_FILE; commit/gitDir: the pinned grading base; env: the lane's
 * environment (dataset paths); recordFile: where the gate records its grades; inputs: recordGradingInputs() from before
 * the lane (without it nothing is graded and the lane holds). Returns { rows (what the gate counts), summary }.
 */
export function gateGradeLane({
  lane = "lane",
  rows = [],
  answersFile = "",
  commit = null,
  gitDir = null,
  env = process.env,
  recordFile = "",
  checkoutRoot = undefined,
  inputs = null,
  timeoutMs = Number(process.env.OMEGA_GATE_GRADING_TIMEOUT_MS || 120000),
  loadReferences = loadGateReferences,
  gradeBatch = runGradingServiceSync,
  gradeHarness = runHarnessGradingSync,
  imageIds = dockerImageIds,
  harnessTimeoutMs = Number(process.env.OMEGA_GATE_HARNESS_GRADING_TIMEOUT_MS || 6 * 3600 * 1000),
} = {}) {
  const startedAt = new Date().toISOString();
  const { records, malformed } = readGradedAnswers(answersFile);
  const recordsByKey = new Map();
  let unattributed = 0;
  for (const record of records) {
    const task = recordTask(record);
    if (!task) { unattributed += 1; continue; }
    const key = taskKey(task.benchmark, task.id);
    if (!recordsByKey.has(key)) recordsByKey.set(key, { ...task, records: [] });
    recordsByKey.get(key).records.push(record);
  }

  // The gate's references, for every task with a recorded answer, from the input bytes recorded before the lane only.
  const tasks = [...recordsByKey.values()].map(({ benchmark, id }) => ({ benchmark, id }));
  const inputCheck = checkGradingInputs(inputs);
  // The gate's reference-loader files on disk against the same record; without a record, the input check
  // above already names that.
  const gateFiles = inputCheck.ok ? checkGateFiles(inputs) : { ok: true, changed: [] };
  const snapshotDir = inputCheck.ok && tasks.length ? mkdtempSync(resolve(tmpdir(), "omega-gate-inputs-")) : null;
  const refs = !inputCheck.ok ? { ok: false, reason: "grading inputs not verified", references: [], missing: [], financeOptions: null }
    : tasks.length ? loadReferences({ tasks, env, inputs, snapshotDir, commit, gitDir, checkoutRoot }) : { ok: true, reason: "", references: [], missing: [], financeOptions: null };
  const inputsChanged = inputCheck.ok ? (Array.isArray(refs.inputsChanged) ? refs.inputsChanged : []) : inputCheck.changed;
  const refByKey = new Map((refs.references || []).map((r) => [taskKey(r.benchmark, r.id), r]));
  // Ruling 75 (d): the finance loader's host Python and pandas versions and program, as the reference loader read them,
  // against the pre-lane record. A difference, or no record, is a named input change: nothing is graded and the lane holds.
  const financeGraded = tasks.some((t) => t.benchmark === "finance") && inputCheck.ok && refs.ok !== false;
  const financeLoaderNow = financeGraded && refs.financeLoader && typeof refs.financeLoader === "object" ? refs.financeLoader : null;
  // (ok null: not compared, because another input change already grades nothing)
  const financeCheck = financeGraded && !inputsChanged.length ? checkFinanceLoader(inputs, financeLoaderNow) : { ok: null, changed: [] };
  if (financeCheck.changed.length) { inputsChanged.push(...financeCheck.changed); refByKey.clear(); }
  const loaderFacts = financeLoaderFacts;
  // SWE and TB2 (C3b 2b2): the references the gate loaded must be the ones the dataset gave before the lane (swe), and
  // every graded task image must be the image recorded before the lane. Any difference is a named input change: nothing
  // is graded and the lane holds, as for a changed data file.
  const harnessRefs = [...refByKey.values()].filter((r) => HARNESS_KINDS.includes(r.benchmark));
  const imagesBefore = inputs && inputs.images && inputs.images.ok ? inputs.images.ids || {} : null;
  if (inputCheck.ok && !inputsChanged.length && harnessRefs.length) {
    const extra = [];
    const sweRecord = (inputs.inputs || []).find((i) => i && i.role === "swe-dataset");
    for (const r of harnessRefs.filter((x) => x.benchmark === "swe")) {
      const before = sweRecord && sweRecord.ok ? (sweRecord.handles || {})[r.id] : undefined;
      if (!sweRecord || !sweRecord.ok) { extra.push("the swe dataset was not recorded before the lane" + (sweRecord && sweRecord.reason ? " (" + sweRecord.reason + ")" : "")); break; }
      if (before !== r.handle) extra.push("swe reference for " + r.id + (before ? " changed during the lane (handle " + before + " before, " + r.handle + " now)" : " was not in the dataset before the lane"));
    }
    if (!imagesBefore) extra.push("the docker images were not recorded before the lane" + (inputs && inputs.images && inputs.images.reason ? " (" + inputs.images.reason + ")" : ""));
    else {
      const now = imageIds(env);
      for (const r of harnessRefs) {
        const name = harnessImageName(r.benchmark, r.reference, env);
        const before = Object.prototype.hasOwnProperty.call(imagesBefore, name) ? imagesBefore[name] : "";
        const current = now.ok ? (now.ids || {})[name] || "" : null;
        if (current === null) { extra.push("the docker images could not be listed after the lane (" + now.reason + ")"); break; }
        if (before && current !== before) extra.push("image " + name + (current ? " changed during the lane (id " + before.slice(7, 23) + " before, " + current.slice(7, 23) + " now)" : " is gone"));
        else if (!before && current && r.benchmark === "tb2") extra.push("image " + name + " appeared during the lane");
      }
    }
    if (extra.length) { inputsChanged.push(...new Set(extra)); refByKey.clear(); }
  }

  // One request per recorded answer whose task the gate holds a reference for: ARC, GAIA and finance to the grading
  // service, SWE and TB2 artifacts to the harness grader.
  const requests = [];
  const harnessRequests = [];
  const requestOf = new Map();
  const snapshotImages = new Set();
  for (const [key, entry] of recordsByKey) {
    const ref = refByKey.get(key);
    if (!ref) continue;
    for (const record of entry.records) {
      if (HARNESS_KINDS.includes(record.kind)) {
        const request = harnessGateRequest(record, ref, { imagesBefore });
        if (!request) continue;
        const id = "h" + (harnessRequests.length + 1);
        harnessRequests.push({ id, ...request });
        requestOf.set(record, id);
        if (request.artifact.kind === "image") snapshotImages.add(request.artifact.image);
        continue;
      }
      const request = gateRequest(record, ref, refs.financeOptions);
      if (!request) continue;
      const id = "g" + (requests.length + 1);
      requests.push({ id, ...request });
      requestOf.set(record, id);
    }
  }
  const serviceRefs = [...refByKey.values()].filter((r) => !HARNESS_KINDS.includes(r.benchmark));
  const batch = requests.length
    ? gradeBatch({ commit, gitDir, references: serviceRefs.map((r) => ({ handle: r.handle, reference: r.reference })), requests, checkoutRoot, timeoutMs })
    : { ok: true, reason: "", commit, hello: null, results: new Map() };
  const harnessBatch = harnessRequests.length
    ? gradeHarness({ commit, gitDir, requests: harnessRequests, env, checkoutRoot, timeoutMs: harnessTimeoutMs,
      settings: { proRepo: snapshotDir ? resolve(snapshotDir, "swe-pro-repo") : "", python: sweTasksPython(env), removeImages: [...snapshotImages] } })
    : { ok: true, reason: "", commit, harness: null, results: new Map() };
  if (snapshotDir) rmSync(snapshotDir, { recursive: true, force: true });

  const mismatches = [];
  const logged = [];
  const taskRecords = [];
  const verdicts = { pass: 0, fail: 0, ungraded: 0 };
  const decided = new Map();
  for (const [key, entry] of recordsByKey) {
    const ref = refByKey.get(key) || null;
    const problems = [];
    const graded = entry.records.map((record) => {
      const requestId = requestOf.get(record);
      const harnessKind = HARNESS_KINDS.includes(record.kind);
      const from = harnessKind ? harnessBatch : batch;
      const reply = requestId ? from.results.get(requestId) : null;
      const gate = !ref ? { referenceMissing: true }
        : !requestId ? { error: "the recorded answer is not gradable" }
        : reply && reply.ok ? (harnessKind ? harnessGradeSummary(reply.result) : gradingReplySummary(record.kind, reply.result))
        : { error: reply ? String(reply.error || "error").slice(0, 160) : (from.ok ? "no reply" : (harnessKind ? "harness grader unavailable" : "grading service unavailable")) };
      const digestOk = record.answerDigest === gradingAnswerDigest(record.kind, record.answer);
      if (!digestOk) problems.push("recorded answer #" + record.seq + " (" + record.kind + ") does not match its digest");
      if (ref && record.handle && record.handle !== ref.handle) problems.push("answer #" + record.seq + " was graded against reference " + record.handle + ", the gate's is " + ref.handle);
      const agree = repliesAgree(record.kind, record.runner, gate);
      if (agree === false) problems.push("answer #" + record.seq + " (" + record.kind + ", " + record.answerDigest + "): the runner recorded " + JSON.stringify(record.runner) + ", the gate graded " + JSON.stringify(gate));
      return { seq: record.seq, kind: record.kind, answerDigest: record.answerDigest, digestOk, gate, runner: record.runner || null, agree };
    });
    const verdict = gateTaskVerdict(entry.benchmark, graded);
    const financeDecider = entry.benchmark === "finance" ? graded.find((g) => g.kind === "finance" && g.gate && g.gate.ok === (verdict === "pass") && g.gate.skipped !== true) : null;
    const attempts = gateAttempts(entry.benchmark, graded);
    decided.set(key, { verdict, problems, financeMetric: financeDecider ? financeDecider.gate.officialMetric : null, answers: graded.length, attempts });
    taskRecords.push({ key, benchmark: entry.benchmark, task: entry.id, gateHandle: ref ? ref.handle : null, graded, attempts,
      ...(entry.benchmark === "finance" ? { financeLoader: loaderFacts(financeLoaderNow) } : {}) });
  }

  // The rows the gate counts.
  const notCovered = {};
  const countedRows = [];
  const seenKeys = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const benchmark = String(row && row.benchmark || "");
    if (!GATE_GRADED_BENCHMARKS.includes(benchmark)) {
      if (benchmark) notCovered[benchmark] = (notCovered[benchmark] || 0) + 1;
      countedRows.push(row);
      continue;
    }
    if (row.canaryNoData === true) { countedRows.push(row); continue; }
    const key = taskKey(benchmark, row.task || row.taskId || row.id || "");
    const firstRowOfTask = !seenKeys.has(key);
    seenKeys.add(key);
    const d = decided.get(key) || { verdict: "ungraded", problems: [], financeMetric: null, answers: 0, attempts: { graded: 0, firstPass: null } };
    const runner = runnerRowVerdict(row);
    const counted = d.verdict === "pass" || d.verdict === "fail" ? d.verdict : (runner === "pass" ? "skip" : runner);
    const reasons = [...d.problems];
    if (runner === "pass" && counted !== "pass") reasons.push("the runner's row says solved; the gate's grading of " + d.answers + " recorded answer(s) says " + d.verdict);
    if (d.verdict === "pass" && runner !== "pass") reasons.push("the gate's grading passes a recorded answer; the runner's row says " + runner);
    for (const reason of reasons) mismatches.push(key + ": " + reason);
    const notes = d.verdict === "fail" && runner === "skip" ? ["the runner's row says skip; the gate graded " + d.answers + " recorded answer(s) as a fail and counts the fail"] : [];
    for (const note of notes) logged.push(key + ": " + note);
    if (firstRowOfTask) verdicts[d.verdict === "pass" || d.verdict === "fail" ? d.verdict : "ungraded"] += 1;
    // Ruling 59 (5): the attempt count is the gate's (ATTEMPTS above); the runner's stays as runnerAttempts.
    const runnerAttempts = { candidates: row.candidates === undefined ? null : row.candidates, gradedAttempt: row.gradedAttempt === undefined ? null : row.gradedAttempt };
    const next = { ...row, solved: counted === "pass", heldOutProven: counted === "pass", oracle: counted,
      candidates: d.attempts.graded, gradedAttempt: counted === "pass" ? d.attempts.firstPass : null,
      gateGraded: { protocol: GATE_GRADING_PROTOCOL, verdict: d.verdict, runner, counted, answers: d.answers, attempts: d.attempts, runnerAttempts } };
    if (benchmark === "finance" && d.financeMetric) {
      next.officialMetric = d.financeMetric;
      next.officialAligned = d.financeMetric === "finance-agent-v2-official-vals";
    }
    countedRows.push(next);
    const taskRecord = taskRecords.find((t) => t.key === key);
    if (taskRecord) Object.assign(taskRecord, { verdict: d.verdict, runner, counted, mismatches: reasons, logged: notes });
    else taskRecords.push({ key, benchmark, task: String(row.task || ""), gateHandle: null, graded: [], verdict: d.verdict, runner, counted, mismatches: reasons, logged: notes });
  }
  for (const [key] of recordsByKey) if (!seenKeys.has(key)) for (const p of decided.get(key).problems) mismatches.push(key + " (no ledger row): " + p);
  // A task with two rows (an early pass and the final row) names each mismatch once.
  for (const list of [mismatches, logged]) { const distinct = [...new Set(list)]; list.length = 0; list.push(...distinct); }

  const hello = batch.hello || null;
  const summary = {
    protocol: GATE_GRADING_PROTOCOL,
    lane,
    startedAt,
    finishedAt: new Date().toISOString(),
    base: batch.commit || commit || null,
    service: requests.length
      ? { ok: batch.ok === true, reason: batch.reason || "", node: hello && hello.node, intrinsicsFrozen: !!(hello && hello.intrinsicsFrozen), modules: hello && Array.isArray(hello.modules) ? hello.modules.map((m) => m.path) : [] }
      : { ok: true, reason: "nothing to grade", modules: [] },
    harness: harnessRequests.length
      ? { ok: harnessBatch.ok === true, reason: harnessBatch.reason || "", base: harnessBatch.commit || null, requests: harnessRequests.length,
        node: harnessBatch.harness && harnessBatch.harness.node, intrinsicsFrozen: !!(harnessBatch.harness && harnessBatch.harness.intrinsicsFrozen),
        modules: harnessBatch.harness ? harnessBatch.harness.modules : [], builtins: harnessBatch.harness ? harnessBatch.harness.builtins : [] }
      : { ok: true, reason: "nothing to grade", requests: 0, modules: [] },
    answersFile: answersFile || null,
    recordFile: recordFile || null,
    records: records.length,
    malformed,
    unattributed,
    references: { ok: refs.ok !== false, reason: refs.reason || "", loaded: refByKey.size, missing: (refs.missing || []).slice(0, MAX_LISTED) },
    loader: refs.loader || (tasks.length ? { ok: false, reason: "not started: the grading inputs are not verified", modules: [] } : { ok: true, reason: "nothing to load", modules: [] }),
    inputs: { verified: inputsChanged.length === 0, recordedAt: (inputs && inputs.recordedAt) || null, changed: inputsChanged.slice(0, MAX_LISTED) },
    gateFiles: { verified: gateFiles.changed.length === 0, changed: gateFiles.changed.slice(0, MAX_LISTED) },
    financeLoader: financeGraded ? { verified: financeCheck.ok, recorded: loaderFacts(inputs && inputs.financeLoader), atGrading: loaderFacts(financeLoaderNow) } : null,
    tasks: verdicts,   // per distinct task with a row: the gate's verdict
    notCovered,
    mismatches: mismatches.slice(0, MAX_LISTED),
    mismatchCount: mismatches.length,
    logged: logged.slice(0, MAX_LISTED),   // disagreements the gate's own grade settles without a hold
    hold: mismatches.length > 0 || inputsChanged.length > 0 || gateFiles.changed.length > 0,
  };
  summary.holdReasons = gateGradingHold([summary]).reasons;
  if (recordFile) {
    try {
      mkdirSync(dirname(recordFile), { recursive: true });
      for (const t of taskRecords) appendFileSync(recordFile, JSON.stringify({ protocol: GATE_GRADING_PROTOCOL, lane, ts: summary.finishedAt, ...t }) + "\n");
      const moduleList = (t) => (t && Array.isArray(t.moduleFiles) ? t.moduleFiles : null);
      if (financeGraded) appendFileSync(recordFile, JSON.stringify({ protocol: GATE_GRADING_PROTOCOL, lane, ts: summary.finishedAt, kind: "finance-loader-modules", recorded: moduleList(inputs && inputs.financeLoader), atGrading: moduleList(financeLoaderNow) }) + "\n");
      appendFileSync(recordFile, JSON.stringify({ ...summary, kind: "summary" }) + "\n");
    } catch {}
  }
  return { rows: countedRows, summary };
}

/** Should the gate hold? A changed grading input, a changed gate loader file or any mismatch in any lane holds, each named. */
export function gateGradingHold(summaries = []) {
  const reasons = [];
  for (const s of Array.isArray(summaries) ? summaries : []) {
    if (!s) continue;
    for (const c of (s.inputs && s.inputs.changed) || []) reasons.push(String(s.lane || "lane") + ": grading input not verified: " + c);
    for (const c of (s.gateFiles && s.gateFiles.changed) || []) reasons.push(String(s.lane || "lane") + ": " + c);
    for (const m of s.mismatches || []) reasons.push(String(s.lane || "lane") + ": " + m);
    if ((s.mismatchCount || 0) > (s.mismatches || []).length) reasons.push(String(s.lane || "lane") + ": " + (s.mismatchCount - s.mismatches.length) + " more mismatch(es) in " + (s.recordFile || "the gate record"));
  }
  return { hold: reasons.length > 0, reasons };
}

/** A fitness-canary verdict with the gate's hold applied: promote only when no lane's gate grading holds. */
export function applyGateGradingHold(verdict, summaries = []) {
  const { hold, reasons } = gateGradingHold(summaries);
  if (!hold) return { ...verdict, gateGradingHold: false };
  return { ...verdict, promote: false, verdict: "hold", gateGradingHold: true, reason: "gate grading hold (a grading input changed, or the runner's verdict is not what the gate graded): " + reasons.slice(0, 4).join(" | ") + (reasons.length > 4 ? " | +" + (reasons.length - 4) + " more" : "") };
}
