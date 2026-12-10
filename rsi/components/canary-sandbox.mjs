// The candidate lane's side of the behaviour sandbox (known issue #84; lead ruling 2026-11-20). Only the child that runs candidate
// code goes in the sandbox (behaviour-sandbox.mjs runSandboxed); the gate's grading, verdict and checksum processes stay outside
// and read what this copies out. Three pieces: a reference-free copy of the task files (the sandbox binds only that copy, never the
// original task dir), the run configuration reshaped into the child's vetted variables (one function, sandboxedLaneSpec), and
// runCandidateLane, which wires them to the sandbox and copies the lane's files out for the gate to grade.
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { copyFileSync as copyFile } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LANE_EXEC_PATHS, LANE_READ_PATHS, LANE_RUN_PARAMS, LANE_TEMP_PATHS, classOfPath, protectedInodeMap, realOrNull, runSandboxed, within } from "./behaviour-sandbox.mjs";
import { isHardDeniedSourceFile } from "./source-path-firewall.mjs";
import { GATE_DATA_ENV, gateArcDir } from "../runtime/gate-grading-inputs.mjs";
import { startCanaryModelStub } from "./canary-model-stub.mjs";
import { EXTRACTORS, TASK_FILE_FORMATS, extractArcTask, hasTestKey } from "./task-extractors.mjs";
import { stageRunnerCtx } from "./runner-ctx.mjs";
import { CANDIDATE_MODE_ARG } from "../runtime/runner-agent-loads.mjs";

/** A file whose name says it holds an expected answer or reference output (in addition to the firewall's own gold/answer-key/secret segments). */
export const EXPECTED_ANSWER_NAME = /(^|[-_.])(expected|answers?|solutions?|gold|ground-?truth|reference|oracle)([-_.]|$)/i;
const NOT_COPIED = new Set(["reference", "grader", "gate-record"]);

function excludedByName(rel) {
  const parts = rel.split("/");
  return isHardDeniedSourceFile(rel) || parts.some((part) => EXPECTED_ANSWER_NAME.test(part.replace(/\.[^.]+$/, "")));
}

/**
 * Copies the task directory's agent-visible inputs into `dest` (fresh files, never links). Left out: every file the firewall's
 * patterns deny or whose name says expected answer, gold, reference or solution, and any file whose real path is in a reference,
 * grader or gate-record tree. An ARC task file ({train, test}) is written through the ARC extractor (test inputs only, no test output), and a
 * JSON file with a `test` key that is not an ARC task file is left out: it is never copied whole. A symlink that leaves the source, or a hardlink to a protected file, is refused (nothing is copied):
 * { ok: true, copied, excluded } or { ok: false, verdict: "sandbox_denied: read <class>" }.
 */
export function copyReferenceFreeTaskDir({ source, dest, trees = [] } = {}) {
  const root = realOrNull(source);
  if (!root || !statSync(root).isDirectory()) return { ok: false, verdict: "sandbox_unavailable: task-input", copied: [], excluded: [] };
  const inodes = protectedInodeMap(trees);
  const inProtectedSource = trees.some((t) => within(root, t.path));
  const copied = [], excluded = [], plan = [];
  const refuse = (klass) => ({ ok: false, verdict: "sandbox_denied: read " + klass, copied: [], excluded: [] });
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(root, full).split(sep).join("/");
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const real = realOrNull(full);
        if (!real || !within(real, root)) return real ? refuse(classOfPath(real, trees)) : refuse("other");
        // A link that stays inside the source is the file it names, under the same rules.
        continue;
      }
      if (st.isDirectory()) { if (excludedByName(rel + "/x")) { excluded.push(rel + "/"); continue; } const verdict = visit(full); if (verdict) return verdict; continue; }
      if (!st.isFile()) continue;
      if (!inProtectedSource && st.nlink > 1 && inodes.has(st.dev + ":" + st.ino)) return refuse(inodes.get(st.dev + ":" + st.ino));
      const klass = classOfPath(full, trees);
      if (excludedByName(rel) || NOT_COPIED.has(klass) && !inProtectedSource) { excluded.push(rel); continue; }
      if (NOT_COPIED.has(klass)) { excluded.push(rel); continue; }
      if (rel.endsWith(".json") && st.size <= 64 * 1024 ** 2) {
        const bytes = readFileSync(full);
        const arc = extractArcTask(bytes);
        if (arc.ok) { plan.push({ full, rel, bytes: arc.bytes }); continue; }
        if (hasTestKey(bytes)) { excluded.push(rel); continue; }
      }
      plan.push({ full, rel });
    }
    return null;
  };
  const refused = visit(root);
  if (refused) return refused;
  for (const { full, rel, bytes } of plan) {
    mkdirSync(join(dest, rel, ".."), { recursive: true });
    if (bytes !== undefined) writeFileSync(join(dest, rel), bytes); else copyFile(full, join(dest, rel));
    copied.push(rel);
  }
  mkdirSync(dest, { recursive: true });
  return { ok: true, copied, excluded };
}

/**
 * The lane's run configuration as the sandboxed child gets it (the one function that reshapes it): only the named run parameters,
 * the temp-dir paths (`${TMP}`) and the staged task inputs (`taskEnv`: variable name -> the reference-free copy). The model socket is set by
 * runSandboxed, not here. Everything else the gate set for the lane (the context dir, canonical runs, live repo, credentials, ...) is dropped and listed
 * by name only. `copyOut` lists the lane files the sandbox writes in its temp dir and the path the gate reads them from.
 */
export function sandboxedLaneSpec({ laneEnv = {}, taskEnv = {} } = {}) {
  const env = {}, dropped = [], copyOut = [];
  for (const [name, value] of Object.entries(laneEnv)) {
    if (LANE_RUN_PARAMS.includes(name) || LANE_READ_PATHS.includes(name) || (LANE_EXEC_PATHS.includes(name) && isAbsolute(String(value)))) env[name] = String(value);
    else if (Object.hasOwn(LANE_TEMP_PATHS, name)) {
      env[name] = "${TMP}/" + LANE_TEMP_PATHS[name];
      if (/\.(jsonl|json)$/.test(LANE_TEMP_PATHS[name])) copyOut.push({ name: LANE_TEMP_PATHS[name], to: String(value) });
    } else if (!Object.hasOwn(taskEnv, name)) dropped.push(name);
  }
  for (const [name, staged] of Object.entries(taskEnv)) env[name] = staged;
  return { env, dropped: dropped.sort(), copyOut };
}

/** The harness preload that turns the child's TCP connects into connects to the model socket (see canary-model-redirect.mjs). */
const REDIRECT_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "canary-model-redirect.mjs");

/**
 * Stages one single-file task input (`taskFiles`: variable name -> { path, format }) through its extractor into `dest`: the staged file
 * is a NEW file with only the agent-visible fields, never the original. A GAIA row's attached file is restaged next to it when it is a
 * plain readable file outside every protected tree; an attachment that cannot be restaged keeps its original path, which the sandbox then
 * refuses to read. { ok: true, file } | { ok: false, verdict }.
 */
function stageTaskFile({ path, format, base }, dest, trees) {
  const extract = EXTRACTORS[format];
  let bytes;
  try { bytes = readFileSync(path); } catch { return { ok: false, verdict: "sandbox_unavailable: task-input" }; }
  let count = 0, inodes = null;
  const attachment = (original) => {
    // gaia-adapter resolves a relative attachment path against the core root (`base`), an absolute one as it is.
    const real = realOrNull(isAbsolute(original) ? original : resolve(base || ".", original));
    if (!real || classOfPath(real, trees) !== "other") return null;
    try {
      const st = lstatSync(real);
      if (!st.isFile() || st.size > 64 * 1024 ** 2) return null;
      if (st.nlink > 1) { inodes ??= protectedInodeMap(trees); if (inodes.has(st.dev + ":" + st.ino)) return null; }
      const to = join(dest, "attachments", String(count++) + "-" + basename(real).replace(/[^A-Za-z0-9._-]/g, "_"));
      mkdirSync(join(dest, "attachments"), { recursive: true });
      copyFile(real, to);
      return to;
    } catch { return null; }
  };
  const out = typeof extract === "function" ? extract(bytes, format === "gaia" ? { attachment } : undefined) : { ok: false };
  if (!out.ok) return { ok: false, verdict: "sandbox_unavailable: task-input" };
  const file = join(dest, basename(path));
  writeFileSync(file, out.bytes);
  return { ok: true, file };
}

/**
 * Runs the candidate's runner child under the sandbox: stages a reference-free copy of each task input (directories by copy, single files
 * through their extractor), reshapes the lane config, starts `node --import <redirect> runnerScript`, and on a finished run writes the lane
 * files it produced to their lane-root paths for the gate. The child has no network sockets; with `model` ({ reply }) the HARNESS starts the
 * model stub on a unix socket in the run's temp dir and the child reaches it only through CANARY_MODEL_SOCKET and the redirect preload (the
 * candidate's code is unchanged); `model` may instead be { start(socketPath) -> { stats(), close() } } for another host-side endpoint (the
 * model proxy). Resolves to the runSandboxed result ({ verdict, ran, stdout, stderr, files, model, ... }); nothing is copied out for a
 * denied, limited or unavailable run.
 */
export async function runCandidateLane({ runnerScript, argvExtra = [], cwd, codeRoots = [], laneEnv = {}, laneRoot, taskEnv = {}, taskFiles = {}, trees = [], model, limits = {}, tmpParent = tmpdir(), runtimeRead = [], ctx } = {}) {
  const staged = [], stagedEnv = {};
  const failed = (verdict) => ({ ran: false, verdict, exitCode: null, signal: null, stdout: "", stderr: "", files: {} });
  try {
    for (const [name, source] of Object.entries(taskEnv)) {
      const dest = realpathSync(mkdtempSync(join(realpathSync(tmpParent), "omega-task-copy-")));
      staged.push(dest);
      const copy = copyReferenceFreeTaskDir({ source, dest, trees });
      if (!copy.ok) return failed(copy.verdict);
      stagedEnv[name] = dest;
    }
    for (const [name, input] of Object.entries(taskFiles)) {
      const dest = realpathSync(mkdtempSync(join(realpathSync(tmpParent), "omega-task-file-")));
      staged.push(dest);
      const one = stageTaskFile(input, dest, trees);
      if (!one.ok) return failed(one.verdict);
      stagedEnv[name] = one.file;
    }
    let redirect = [];
    if (model !== undefined && model !== null) {
      const dest = realpathSync(mkdtempSync(join(realpathSync(tmpParent), "omega-model-redirect-")));
      staged.push(dest);
      writeFileSync(join(dest, "canary-model-redirect.mjs"), readFileSync(REDIRECT_SOURCE));
      redirect = ["--import", join(dest, "canary-model-redirect.mjs")];
    }
    const modelStub = model === undefined || model === null ? null
      : typeof model.start === "function" ? (socketPath) => model.start(socketPath)
      : (socketPath) => startCanaryModelStub({ reply: model.reply ?? "ok", socketPath });
    // The runner's ctx: only the staged agent-side helpers, pointed at by launch variables. The operator ctx tree is never bound and
    // OMEGA_CTX is never set for the child (sandboxedLaneSpec drops it). A helper that cannot be staged holds the lane.
    const ctxStage = typeof ctx === "string" && ctx !== "" ? realOrNull(ctx) : null;
    if (ctxStage === null) return failed("sandbox_unavailable: runner-ctx");
    const ctxDest = realpathSync(mkdtempSync(join(realpathSync(tmpParent), "omega-runner-ctx-")));
    staged.push(ctxDest);
    const stagedCtx = stageRunnerCtx({ ctx: ctxStage, dest: join(ctxDest, "ctx") });
    if (!stagedCtx.ok) return failed(stagedCtx.verdict);
    const spec = sandboxedLaneSpec({ laneEnv, taskEnv: { ...stagedEnv, ...stagedCtx.env } });
    // Candidate mode: the gate's fixed argument. Any copy the caller passed is removed first, so it is set here and nowhere else.
    const candidateArgv = [...argvExtra.filter((arg) => arg !== CANDIDATE_MODE_ARG), CANDIDATE_MODE_ARG];
    const result = await runSandboxed({
      argv: [process.execPath, ...redirect, runnerScript, ...candidateArgv], cwd, codeRoots: [...codeRoots, ...staged], runtimeRead, trees, laneEnv: spec.env, limits,
      modelStub, tmpParent
    });
    if (result.verdict === "ok" || result.verdict === "candidate_failed") {
      for (const { name, to } of spec.copyOut) if (Object.hasOwn(result.files, name)) { mkdirSync(join(to, ".."), { recursive: true }); copyFileSyncText(to, result.files[name]); }
    }
    return { ...result, dropped: spec.dropped };
  } finally {
    for (const dir of staged) rmSync(dir, { recursive: true, force: true });
  }
}

function copyFileSyncText(to, text) { writeFileSync(to, text); }

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "canary-sandbox-cli.mjs");

/**
 * The same run for a synchronous caller (the gate's canary lane is synchronous): a child of this module's CLI runs runCandidateLane
 * and prints one JSON result line. Resolves to the runSandboxed-shaped result, or { ran: false, verdict: "sandbox_unavailable: cli" }
 * when the CLI itself fails, so a broken wrapper holds the candidate and never runs it unsandboxed.
 */
export function runCandidateLaneSync(request, { timeoutMs = 3_600_000 } = {}) {
  const res = spawnSync(process.execPath, [CLI], { input: JSON.stringify(request), encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  const failed = { ran: false, verdict: "sandbox_unavailable: cli", exitCode: null, signal: null, stdout: "", stderr: "", files: {} };
  if (res.error || res.status !== 0) return failed;
  for (const line of String(res.stdout).split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try { const parsed = JSON.parse(line); if (typeof parsed.verdict === "string") return parsed; } catch { /* not the result line */ }
  }
  return failed;
}

/**
 * The request the gate's canary lane hands runCandidateLaneSync for one candidate runner child: the whole lane environment (the spec
 * keeps only the vetted names), the task inputs the gate's own data variables name: DIRECTORIES (copied reference-free) and the GAIA and
 * finance tasks files (rewritten by their agent-visible extractors, `taskFiles`). Any other single file (the finance official results, an
 * unknown format, a file an extractor refuses) mixes in or is reference data and is not staged: its variable is left out and its name is
 * listed in `unstaged`. Plus the read roots (the candidate's checkout and the built core). The 64 GiB address-space cap is not memory:
 * node's fetch needs that much virtual space (a 4-8 GiB cap makes undici's wasm fail to start).
 */
export function candidateLaneRequest({ runnerScript, argvExtra = [], cwd, env = {}, repoRoot, coreRoot, coreDist, laneRoot, wallMs, model } = {}) {
  const taskEnv = {}, taskFiles = {}, unstaged = [];
  const names = [...new Set([...Object.values(GATE_DATA_ENV), "OMEGA_ARC_DIR"])];
  for (const name of names) {
    const path = name === "OMEGA_ARC_DIR" ? gateArcDir(env) : env[name];
    if (typeof path !== "string" || path === "") continue;
    let st; try { st = statSync(path); } catch { continue; }
    if (st.isDirectory()) taskEnv[name] = path;
    else if (Object.hasOwn(TASK_FILE_FORMATS, name) && st.isFile() && st.size <= 64 * 1024 ** 2) {
      // A known single-file format is staged through its extractor; a file the extractor refuses stays unstaged (the lane is held, never given the whole file).
      const format = TASK_FILE_FORMATS[name];
      let ok = false; try { ok = EXTRACTORS[format](readFileSync(path)).ok === true; } catch { ok = false; }
      if (ok) taskFiles[name] = { path, format, ...(coreRoot ? { base: coreRoot } : {}) }; else unstaged.push(name);
    } else unstaged.push(name);
  }
  const isDir = (path) => { try { return typeof path === "string" && path !== "" && statSync(path).isDirectory(); } catch { return false; } };
  const distDir = typeof coreDist === "string" && !isDir(coreDist) ? dirname(coreDist) : coreDist; // OMEGA_CORE_DIST names the built index.js
  // The built core imports its workspace packages through pnpm's symlinks, so the child reads the workspace's node_modules and packages/ (built
  // source the candidate already has a copy of); neither holds benchmark data, a grader or a gate file (an overlap with a protected tree is refused).
  // OMEGA_PYTHON as an absolute path (the finance loader's pandas venv): its venv root is a read root, so the interpreter and its packages are readable and nothing else opens.
  const pythonRoot = typeof env.OMEGA_PYTHON === "string" && isAbsolute(env.OMEGA_PYTHON) ? dirname(dirname(env.OMEGA_PYTHON)) : null;
  const codeRoots = [cwd, distDir, ...(coreRoot ? [join(coreRoot, "node_modules"), join(coreRoot, "packages")] : []), ...(pythonRoot ? [pythonRoot] : [])].filter((path) => isDir(path));
  return {
    runnerScript, argvExtra, cwd, codeRoots, laneEnv: env, laneRoot, taskEnv, taskFiles, repoRoot, unstaged: unstaged.sort(),
    ...(model === undefined ? {} : { model }),
    limits: { memoryBytes: 64 * 1024 ** 3, ...(wallMs === undefined ? {} : { wallMs }) },
    ...(typeof env.OMEGA_CTX === "string" && env.OMEGA_CTX !== "" ? { ctx: env.OMEGA_CTX } : {})
  };
}
