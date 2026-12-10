#!/usr/bin/env node
// gate-grading-inputs - the promote gate grades a canary lane only against data files whose bytes are the ones it recorded
// before the lane ran (C3b 2a close; round0d/C3b-conformance-2a-fix.md, MEDIUM 2).
//
// WHY. The gate builds each task's reference data from the dataset files (gate-grading.mjs --load-references) and hands the
// finance official-results path to its grading service. It reads them AFTER the candidate's lane has run, and the lane's
// runner can write any file the user can, so code in an editable module could change the expected answers the gate then
// grades against.
//
// WHAT.
//   recordGradingInputs({ env })       before a lane starts: the gate resolves, with the lane's environment, every file its
//                                      grading reads and records the sha256 of each, or that it is absent: the ARC task
//                                      directory (every *.json in it), the GAIA tasks file, the finance tasks file and the
//                                      finance official-results file. The paths are the adapters' own constants, read in a
//                                      child of this file started with the lane's environment, so they are the files the
//                                      runner and the gate's loader read.
//   checkGradingInputs(record, dir?)   after the lane, before anything is graded: reads each recorded file once and compares
//                                      it (and the ARC directory's file list) with the record. With `dir` (the gate's
//                                      reference loader passes a fresh directory) it also writes the bytes it checked
//                                      there, and returns the environment that points the loader and the adapters at those
//                                      copies, so the references and the official results are graded from the checked
//                                      bytes only. Any difference is a named change; the gate then grades nothing and holds.
//   checkGateFiles(record)             the record also holds the sha256 of the gate's own reference-loader
//                                      files on disk (GATE_REFERENCE_LOADER_FILES, under the gate's tree). The loader no
//                                      longer imports them (it runs from a blob-pinned checkout of the base commit,
//                                      gate-grading.mjs), so a change to one changes no grade; after the lane the gate
//                                      compares them and names each change, and the lane holds.
//   SWE-bench and Terminal-Bench (C3b 2b2): the record also holds what their grades read. tb2-tasks: every task.toml,
//                                      instruction.md and tests/ file of every task root in the Harbor cache (the gate's
//                                      loader reads the checked copies of the graded tasks' roots); swe-pro-repo: every file
//                                      under the official eval repo's run_scripts/ and dockerfiles/ (the gate's driver uses
//                                      the checked copies); swe-dataset: when the lane runs SWE, each instance's reference
//                                      handle, from the dataset loaded before the lane (gate-grading.mjs compares the
//                                      handles of the references it loads after the lane); images: the local docker image
//                                      id of every image name (gate-grading.mjs checks the graded tasks' images and grades
//                                      from the recorded id).
//   finance loader (C3b 2b close, ruling 75 (d); round 2; round 3): when the lane runs finance, the record also holds
//                                      what finance-adapter.mjs financeLoaderToolchain() reports: the host Python load()
//                                      runs, its version, the pandas version, the sha256 of the loader's Python program
//                                      and the path and sha256 of every module file the whole loader program executes
//                                      and of each .pth start-up file its interpreter reads (moduleFiles: pandas, numpy,
//                                      the standard library, bytecode, compiled modules, the executable, .pth files).
//                                      checkFinanceLoader(record, now) compares them with what the gate's reference
//                                      loader reads when it grades (gate-grading.mjs); a difference, or no record, is a
//                                      named change: nothing is graded and the lane holds. Python and pandas are not
//                                      pinned. Not seen: a file outside this list (a library a compiled module loads).
// NOT COVERED. Reads: code in an editable module can still READ these files (only an OS-level sandbox stops that). A change
// made before the record (for example by an earlier candidate that was held) is not seen; the hold that candidate got
// names the file.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const GATE_GRADING_INPUTS_PROTOCOL = "omega-gate-grading-inputs/v1";
const THIS_FILE = fileURLToPath(import.meta.url);
const HERE = dirname(THIS_FILE);
const GATE_ROOT = resolve(HERE, "../..");
// The gate's reference loader (gate-reference-loader.mjs) and its whole import closure. gate-grading.mjs checks them out at
// the base commit from their git blobs and runs the loader from there; the copies in the gate's tree are only recorded.
export const GATE_REFERENCE_LOADER_ENTRY = "rsi/runtime/gate-reference-loader.mjs";
export const GATE_REFERENCE_LOADER_FILES = Object.freeze([
  GATE_REFERENCE_LOADER_ENTRY,
  "rsi/runtime/gate-grading.mjs",
  "rsi/runtime/gate-grading-inputs.mjs",
  "rsi/runtime/omega-org/grading-client.mjs",
  "rsi/runtime/omega-org/task-reference.mjs",
  "rsi/runtime/gaia-adapter.mjs",
  "rsi/runtime/finance-adapter.mjs",
  "rsi/runtime/omega-org/finance-figures.mjs",
  "rsi/components/runtime-paths.mjs",
  "rsi/runtime/harness-tasks.mjs",
  "rsi/runtime/gate-harness-grading.mjs",
]);
// Each single-file input and the variable that points the adapters (and the runner) at it.
const FILE_INPUTS = Object.freeze({
  "gaia-tasks": "OMEGA_GAIA_TASKS_FILE",
  "finance-tasks": "OMEGA_FINANCE_TASKS_FILE",
  "finance-official-results": "OMEGA_FINANCE_VALS_RESULTS",
});
// The SWE and TB2 grading inputs (C3b 2b2) and the variable that points the gate's loader and driver at their checked copies.
const TREE_INPUTS = Object.freeze({ "tb2-tasks": "OMEGA_TB2_TASKS_DIR", "swe-pro-repo": "OMEGA_SWE_PRO_REPO" });
const SWE_PRO_SUBDIRS = Object.freeze(["run_scripts", "dockerfiles"]);
/** Role -> the environment variable that names each benchmark data input the gate grades against (the behaviour sandbox denies them). */
export const GATE_DATA_ENV = Object.freeze({ ...FILE_INPUTS, ...TREE_INPUTS });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readBytes = (file) => { try { return readFileSync(file); } catch { return null; } };
const jsonNames = (dir) => { try { return readdirSync(dir).filter((name) => name.endsWith(".json")).sort(); } catch { return null; } };

/** The ARC task directory the gate's loader reads: OMEGA_ARC_DIR, else <OMEGA_CTX>/ARC-AGI-2/data/evaluation. */
export function gateArcDir(env = process.env) {
  const ctx = env.OMEGA_CTX || "";
  return env.OMEGA_ARC_DIR || (ctx ? resolve(ctx, "ARC-AGI-2/data/evaluation") : "");
}

function describeInput(role, path) {
  const abs = typeof path === "string" && path ? resolve(path) : null;
  if (role === "arc") {
    const names = abs ? jsonNames(abs) : null;
    if (!names) return { role, path: abs, exists: false, files: {} };
    const files = {};
    for (const name of names) { const bytes = readBytes(join(abs, name)); files[name] = bytes ? sha256(bytes) : null; }
    return { role, path: abs, exists: true, files };
  }
  const bytes = abs ? readBytes(abs) : null;
  return bytes ? { role, path: abs, exists: true, sha256: sha256(bytes), bytes: bytes.length } : { role, path: abs, exists: false };
}

// Every regular file under abs/<sub> for each sub, as { "<sub>/<rel>": sha256 } (null: abs is not a directory).
function treeDigests(abs, subs) {
  const files = {};
  const walk = (dir) => {
    let names = [];
    try { names = readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      const file = join(dir, name);
      let st;
      try { st = statSync(file); } catch { continue; }
      if (st.isDirectory()) walk(file);
      else if (st.isFile()) { const bytes = readBytes(file); if (bytes) files[relative(abs, file).split(sep).join("/")] = sha256(bytes); }
    }
  };
  try { if (!statSync(abs).isDirectory()) return null; } catch { return null; }
  for (const sub of subs) walk(join(abs, sub));
  return files;
}
// tb2-tasks: each task root's task.toml, instruction.md and tests/ (relative to the tasks directory), and the roots.
function describeTb2Tasks(tasksDir, roots) {
  const abs = typeof tasksDir === "string" && tasksDir ? resolve(tasksDir) : null;
  if (!abs || !Array.isArray(roots)) return { role: "tb2-tasks", path: abs, exists: false, roots: [], files: {} };
  const files = {};
  const kept = [];
  for (const root of roots) {
    const rel = relative(abs, resolve(String(root.dir || ""))).split(sep).join("/");
    if (!root.id || rel.startsWith("..")) continue;
    kept.push({ id: String(root.id), rel });
    const prefix = rel ? rel + "/" : "";
    for (const name of ["task.toml", "instruction.md"]) { const bytes = readBytes(join(abs, prefix, name)); if (bytes) files[prefix + name] = sha256(bytes); }
    const tests = treeDigests(join(abs, prefix || "."), ["tests"]) || {};
    for (const [k, v] of Object.entries(tests)) files[prefix + k] = v;
  }
  return { role: "tb2-tasks", path: abs, exists: true, roots: kept, files };
}
function describeSweProRepo(proRepo) {
  const abs = typeof proRepo === "string" && proRepo ? resolve(proRepo) : null;
  const files = abs ? treeDigests(abs, SWE_PRO_SUBDIRS) : null;
  return files ? { role: "swe-pro-repo", path: abs, exists: true, files } : { role: "swe-pro-repo", path: abs, exists: false, files: {} };
}
/** The local docker image ids by name ("<repository>:<tag>" -> "sha256:..."), with the lane's DOCKER_HOST. */
export function dockerImageIds(env = process.env) {
  const r = spawnSync("docker", ["image", "ls", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}"], { env: { ...env }, encoding: "utf8", timeout: 60000, maxBuffer: 16 << 20 });
  if (r.error || r.status !== 0) return { ok: false, reason: "docker image ls failed: " + String(r.error ? r.error.message : (r.stderr || "exit " + r.status)).trim().slice(0, 200), ids: {} };
  const ids = {};
  for (const line of String(r.stdout || "").split("\n")) {
    const m = /^(\S+) (sha256:[0-9a-f]{64})$/.exec(line.trim());
    if (m && !m[1].endsWith(":<none>")) ids[m[1]] = m[2];
  }
  return { ok: true, reason: "", ids };
}
/** The benchmarks a lane's runner is set to run (OMEGA_ORG_SELECTED_BENCHMARKS, OMEGA_ORG_BENCHMARK). */
export function laneBenchmarks(env = process.env) {
  return [...new Set([...String(env.OMEGA_ORG_SELECTED_BENCHMARKS || "").split(","), String(env.OMEGA_ORG_BENCHMARK || "")].map((b) => b.trim()).filter(Boolean))];
}

// The sha256 of each reference-loader file in the gate's tree (null when it is absent).
function gateFileDigests(root = GATE_ROOT) {
  const files = {};
  for (const rel of GATE_REFERENCE_LOADER_FILES) { const bytes = readBytes(join(root, rel)); files[rel] = bytes ? sha256(bytes) : null; }
  return { root, files };
}

/**
 * Before a lane: { protocol, recordedAt, ok, reason, inputs: [{ role, path, exists, sha256 | files }], gateFiles: { root,
 * files }, images, financeLoader }.
 */
export function recordGradingInputs({ env = process.env, timeoutMs = 60000 } = {}) {
  const recordedAt = new Date().toISOString();
  const res = spawnSync(process.execPath, [THIS_FILE, "--paths"], { env: { ...env }, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 << 20, cwd: HERE });
  let paths = null;
  try { paths = JSON.parse(String(res.stdout || "").trim().split("\n").pop()); } catch {}
  if (!paths || typeof paths !== "object") {
    const why = res.error ? String(res.error.message || res.error) : "exit " + (res.signal || res.status) + " " + String(res.stderr || "").trim().slice(-300);
    return { protocol: GATE_GRADING_INPUTS_PROTOCOL, recordedAt, ok: false, reason: "the input paths could not be resolved: " + why, inputs: [] };
  }
  const inputs = [describeInput("arc", paths.arc), ...Object.keys(FILE_INPUTS).map((role) => describeInput(role, paths[role]))];
  inputs.push(describeTb2Tasks(paths["tb2-tasks"], paths["tb2-roots"]), describeSweProRepo(paths["swe-pro-repo"]));
  if (paths["swe-dataset"]) inputs.push({ role: "swe-dataset", ...paths["swe-dataset"] });
  const benchmarks = laneBenchmarks(env);
  const images = !benchmarks.length || benchmarks.includes("swe") || benchmarks.includes("tb2")
    ? dockerImageIds(env) : { ok: false, reason: "not recorded: the lane runs no SWE-bench or Terminal-Bench task", ids: {} };
  const financeLoader = paths["finance-loader"] && typeof paths["finance-loader"] === "object"
    ? paths["finance-loader"] : { ok: false, reason: "not recorded: the lane runs no finance task" };
  return { protocol: GATE_GRADING_INPUTS_PROTOCOL, recordedAt, ok: true, reason: "", inputs, gateFiles: gateFileDigests(), images, financeLoader };
}

/**
 * When the gate grades finance (ruling 75 (d); ruling 80; C3b round 3): { ok, changed: [named change] } for the finance
 * loader's host Python version (the whole sys.version), pandas version, program sha256 and moduleFiles (path and sha256
 * of each module file the loader program executes and each .pth start-up file) read at grading (`now`) against the record.
 */
export function checkFinanceLoader(record, now) {
  const before = record && record.financeLoader;
  if (!before || before.ok !== true) {
    return { ok: false, changed: ["finance loader: the host Python and pandas were not recorded before the lane" + (before && before.reason ? " (" + before.reason + ")" : "")] };
  }
  if (!now || now.ok !== true) {
    return { ok: false, changed: ["finance loader: the host Python and pandas could not be read at grading (" + (now && now.reason ? now.reason : "the pinned base's finance-adapter.mjs reports no toolchain") + ")"] };
  }
  const changed = [];
  const show = (field, v) => (v == null ? "none" : field === "loaderSha256" ? "sha256 " + String(v).slice(0, 16) : JSON.stringify(String(v)));
  for (const [field, what] of [["pythonVersion", "host Python version"], ["pandasVersion", "pandas version"], ["loaderSha256", "loader program"]]) {
    if (before[field] !== now[field]) changed.push("finance loader: " + what + " " + show(field, before[field]) + " before the lane, " + show(field, now[field]) + " at grading");
  }
  // Every module file the loader executes and .pth start-up file, by path and sha256 (named by loaderFileName); a record
  // or a reading without the list is a change.
  const files = (t) => (Array.isArray(t && t.moduleFiles) ? new Map(t.moduleFiles.map((f) => [String(f && f.path), f && f.sha256 ? String(f.sha256) : null])) : null);
  const was = files(before), is = files(now), hash = (v) => (v ? "sha256 " + v.slice(0, 16) : "unreadable");
  if (!was) changed.push("finance loader: the module files the loader executes were not recorded before the lane");
  else if (!is) changed.push("finance loader: the module files the loader executes could not be read at grading");
  else {
    for (const [path, sha] of was) {
      if (!is.has(path)) changed.push("finance loader: " + loaderFileSeen(path, "before the lane, not at grading"));
      else if (is.get(path) !== sha || !sha) changed.push("finance loader: " + loaderFileName(path) + " changed (" + hash(sha) + " before the lane, " + hash(is.get(path)) + " at grading)");
    }
    for (const path of is.keys()) if (!was.has(path)) changed.push("finance loader: " + loaderFileSeen(path, "at grading, not before the lane"));
  }
  return { ok: changed.length === 0, changed };
}

/**
 * What a finance grade records of the loader (C3b round 3): the versions, the program's sha256 and, for the module files,
 * their count and one sha256 over the sorted [path, sha256] list (the full list stays in the pre-lane record and in the
 * gate record's "finance-loader-modules" line). null for none.
 */
export function financeLoaderFacts(t) {
  if (!t) return null;
  const list = Array.isArray(t.moduleFiles) ? t.moduleFiles.map((f) => [String(f && f.path), f && f.sha256 ? String(f.sha256) : null]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) : null;
  return { python: t.python ?? null, pythonVersion: t.pythonVersion ?? null, pandasVersion: t.pandasVersion ?? null, loaderSha256: t.loaderSha256 ?? null,
    moduleFiles: list ? { count: list.length, sha256: sha256(JSON.stringify(list)) } : null };
}

/**
 * After the lane, in the gate process: { ok, changed: [named change] } for the gate's reference-loader files on disk
 * against the record. A record without them is one named change.
 */
export function checkGateFiles(record) {
  const recorded = record && record.gateFiles;
  if (!recorded || typeof recorded.root !== "string" || !recorded.files || typeof recorded.files !== "object") {
    return { ok: false, changed: ["the gate's reference-loader files were not recorded before the lane"] };
  }
  const changed = [];
  const now = gateFileDigests(recorded.root).files;
  for (const rel of GATE_REFERENCE_LOADER_FILES) {
    const before = Object.prototype.hasOwnProperty.call(recorded.files, rel) ? recorded.files[rel] : undefined;
    const file = join(recorded.root, rel);
    if (before === undefined) changed.push("gate file " + file + " was not recorded before the lane");
    else if (before === null && now[rel]) changed.push("gate file " + file + " appeared during the lane");
    else if (before && !now[rel]) changed.push("gate file " + file + " is gone");
    else if (before && now[rel] !== before) changed.push("gate file " + file + " changed during the lane (sha256 " + before.slice(0, 16) + " before, " + now[rel].slice(0, 16) + " now)");
  }
  return { ok: changed.length === 0, changed };
}

// A tree input after the lane: each recorded file compared, appeared files named; the checked bytes of the files `keep`
// selects copied under target (tb2 roots are copied to target/h/<id>/..., the layout harness-tasks.mjs discovers).
function checkTree(input, target, keep, changed) {
  const what = input.role === "tb2-tasks" ? "tb2 task file " : "swe eval file ";
  if (!input.exists) return;
  const now = input.role === "tb2-tasks"
    ? describeTb2Tasks(input.path, (input.roots || []).map((r) => ({ id: r.id, dir: join(input.path, r.rel) }))).files
    : (treeDigests(input.path, SWE_PRO_SUBDIRS) || {});
  for (const rel of Object.keys(now)) if (!Object.prototype.hasOwnProperty.call(input.files || {}, rel)) changed.push(what + join(input.path, rel) + " appeared during the lane");
  for (const [rel, before] of Object.entries(input.files || {})) {
    if (!now[rel]) { changed.push(what + join(input.path, rel) + " is gone"); continue; }
    if (now[rel] !== before) { changed.push(what + join(input.path, rel) + " changed during the lane (sha256 " + before.slice(0, 16) + " before, " + now[rel].slice(0, 16) + " now)"); continue; }
    if (!target) continue;
    const dest = keep(rel);
    if (!dest) continue;
    const bytes = readBytes(join(input.path, rel));
    if (!bytes || sha256(bytes) !== before) { changed.push(what + join(input.path, rel) + " changed while it was copied"); continue; }
    mkdirSync(dirname(join(target, dest)), { recursive: true });
    writeFileSync(join(target, dest), bytes, { mode: 0o444 });
  }
}

/**
 * After the lane: { ok, changed: [named change], env } (see WHAT above). `dir` (optional) receives the checked bytes; `env`
 * then points the ARC directory and the three files at those copies (an input absent before the lane, or one whose path
 * could not be resolved, at a path that does not exist), and the tb2 tasks directory and the SWE eval repo at copies of
 * the graded tasks' files (options.tb2Ids, options.sweIds).
 */
export function checkGradingInputs(record, dir = null, { tb2Ids = [], sweIds = [] } = {}) {
  const env = {};
  if (!record || record.protocol !== GATE_GRADING_INPUTS_PROTOCOL || record.ok !== true || !Array.isArray(record.inputs)) {
    return { ok: false, changed: ["the grading inputs were not recorded before the lane" + (record && record.reason ? " (" + record.reason + ")" : "")], env };
  }
  const changed = [];
  if (dir) mkdirSync(dir, { recursive: true });
  for (const input of record.inputs) {
    const target = dir ? join(dir, input.role) : null;
    if (input.role === "arc") {
      if (target) env.OMEGA_ARC_DIR = target;
      if (!input.path) continue;
      const names = jsonNames(input.path);
      if (!input.exists) { if (names) changed.push("arc task directory " + input.path + " appeared during the lane"); continue; }
      if (!names) { changed.push("arc task directory " + input.path + " is gone"); continue; }
      const before = Object.keys(input.files || {});
      for (const name of names) if (!before.includes(name)) changed.push("arc task file " + join(input.path, name) + " appeared during the lane");
      if (target) mkdirSync(target, { recursive: true });
      for (const name of before) {
        const bytes = names.includes(name) ? readBytes(join(input.path, name)) : null;
        const now = bytes ? sha256(bytes) : null;
        if (now !== input.files[name]) changed.push("arc task file " + join(input.path, name) + (now ? " changed during the lane (sha256 " + String(input.files[name]).slice(0, 16) + " before, " + now.slice(0, 16) + " now)" : " is gone"));
        else if (target && bytes) writeFileSync(join(target, name), bytes, { mode: 0o444 });
      }
      continue;
    }
    if (input.role === "swe-dataset") continue;   // compared by gate-grading.mjs against the references it loads
    if (TREE_INPUTS[input.role]) {
      const target = dir ? join(dir, input.role) : null;
      if (target) { env[TREE_INPUTS[input.role]] = target; mkdirSync(target, { recursive: true }); }
      const rootOf = new Map((input.roots || []).map((r) => [r.rel, r.id]));
      const keep = input.role === "tb2-tasks"
        ? (rel) => { for (const [rootRel, id] of rootOf) { if (!tb2Ids.includes(id)) continue; const prefix = rootRel ? rootRel + "/" : ""; if (rel.startsWith(prefix) && !rel.slice(prefix.length).startsWith("../")) return "h/" + id + "/" + rel.slice(prefix.length); } return null; }
        : (rel) => { const parts = rel.split("/"); const inst = (parts[0] === "run_scripts" ? parts[1] : parts[2]) || ""; return sweIds.some((id) => inst.startsWith(String(id))) ? rel : null; };
      checkTree(input, target, keep, changed);
      continue;
    }
    if (!FILE_INPUTS[input.role]) { changed.push("unknown grading input " + String(input.role)); continue; }
    if (target) env[FILE_INPUTS[input.role]] = target;
    if (!input.path) continue;
    const bytes = readBytes(input.path);
    if (!input.exists) { if (bytes) changed.push(input.role + " file " + input.path + " appeared during the lane"); continue; }
    const now = bytes ? sha256(bytes) : null;
    if (now !== input.sha256) changed.push(input.role + " file " + input.path + (now ? " changed during the lane (sha256 " + input.sha256.slice(0, 16) + " before, " + now.slice(0, 16) + " now)" : " is gone"));
    else if (target) writeFileSync(target, bytes, { mode: 0o444 });
  }
  return { ok: changed.length === 0, changed, env };
}

// --paths: the input paths the adapters resolve under this process's environment (the lane's).
// An adapter that does not load leaves its paths unresolved (null): the gate's loader then reads nothing for it.
async function pathsCli() {
  const out = { arc: gateArcDir(process.env) };
  // SWE and TB2 (C3b 2b2): the Harbor tasks directory and its roots, the SWE eval repo, and (when the lane runs SWE) each
  // instance's reference handle from the dataset as it is now.
  // A lane that names its benchmarks records only theirs (an ARC smoke canary hashes no Harbor cache); one that names none
  // records both trees.
  const benchmarks = laneBenchmarks(process.env);
  const runs = (b) => !benchmarks.length || benchmarks.includes(b);
  try {
    const harness = await import(new URL("./harness-tasks.mjs", import.meta.url).href);
    if (runs("tb2")) {
      out["tb2-tasks"] = harness.tb2TasksDir(process.env);
      out["tb2-roots"] = harness.discoverTb2TaskRoots(out["tb2-tasks"]).map((r) => ({ id: r.id, dir: r.taskDir }));
    }
    const ctx = process.env.OMEGA_CTX || process.env.OMEGA_CONTEXT_ROOT || "";
    if (runs("swe")) out["swe-pro-repo"] = process.env.OMEGA_SWE_PRO_REPO || (ctx ? resolve(ctx, "swebench-pro-os") : null);
    if (benchmarks.includes("swe")) {
      const { referenceHandle } = await import(new URL("./omega-org/grading-client.mjs", import.meta.url).href);
      try {
        const handles = {};
        for (const task of harness.loadSweTasks({ env: process.env })) handles[String(task.id)] = referenceHandle(harness.sweReference(task));
        out["swe-dataset"] = { ok: true, handles };
      } catch (e) { out["swe-dataset"] = { ok: false, reason: String(e && e.message || e).slice(0, 200), handles: {} }; }
    }
  } catch {}
  for (const [benchmark, file] of [["gaia", "./gaia-adapter.mjs"], ["finance", "./finance-adapter.mjs"]]) {
    let adapter = {};
    try { adapter = await import(new URL(file, import.meta.url).href); } catch {}
    if (benchmark === "gaia") out["gaia-tasks"] = adapter.GAIA_TASKS_FILE || null;
    else Object.assign(out, { "finance-tasks": adapter.FINANCE_TASKS_FILE || null, "finance-official-results": (adapter.FINANCE_GRADING_OPTIONS || {}).officialResultsFile || null });
    // Ruling 75 (d): the finance loader's host Python and pandas versions, program sha256 and module files (round 3).
    if (benchmark === "finance" && runs("finance")) {
      out["finance-loader"] = typeof adapter.financeLoaderToolchain === "function" ? adapter.financeLoaderToolchain()
        : { ok: false, reason: "finance-adapter.mjs reports no toolchain" };
    }
  }
  process.stdout.write(JSON.stringify(out) + "\n");
}

// How checkFinanceLoader names a listed file (C3b round 3 polish): a .pth file is not a module but a start-up file of the
// interpreter, whose site initialisation reads it and runs its import lines before the loader program.
function loaderFileName(path) {
  return (String(path).endsWith(".pth") ? "start-up file " : "module file ") + path;
}
function loaderFileSeen(path, when) {
  return loaderFileName(path) + (String(path).endsWith(".pth") ? " was listed " : " was executed by the loader ") + when;
}

const invokedAsScript = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(THIS_FILE); } catch { return false; } })();
if (invokedAsScript && process.argv.includes("--paths")) await pathsCli();
