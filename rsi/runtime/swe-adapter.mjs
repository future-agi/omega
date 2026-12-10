// swe-adapter.mjs — per-benchmark ADAPTER for SWE-bench **Pro** (ScaleAI/SWE-bench_Pro, 731 tasks),
// so the ONE society-org can run it. Bridges the OFFICIAL ScaleAI Pro evaluation: each instance ships a
// PREBUILT docker image (jefzda/sweap-images:{dockerhub_tag}) and per-instance run_script.sh + parser.py.
// The ORACLE reproduces the official `eval_with_docker` flow EXACTLY (pull image → mount a /workspace with
// the candidate patch + the official run_script/parser → run the official entryscript inside the container →
// parse output.json → resolved iff every fail_to_pass + pass_to_pass test PASSES). NO new solver, NO new
// grader — the oracle is the REAL execution-grounded Pro harness.
//
// CONTRACT (ESM) — UNCHANGED from the Verified adapter:
//   load()              -> tasks [{id, benchmark:'swe', repo, base, problem, requirements, interface, _f2p, _p2p, _image, _setup, _gold, _tests}]
//                          (_f2p/_p2p/_setup/_gold/_tests are reference fields: since C3b 2b2 task-reference.mjs removes them
//                          from every task object at load, and the oracle router hands them back to this oracle only)
//   memberTools(ctx)    -> [tool,...] the tools members need to SOLVE (repo read/grep/list + patch-applies check)
//   brief(task)         -> the benchmark-aware member instruction (produce a unified diff → propose_solution({patch}))
//   oracle(task, cands) -> { ok, reason, by } — grade the latest patch via the REAL Pro eval; THROW on infra-missing
//
// IMPORTANT (governance / integrity): the ORACLE never peeks at task._gold. It RUNS the Pro harness in docker.
// _gold exists ONLY so a smoke/test driver has a known-correct candidate to feed in. brief()+memberTools() never
// expose gold/tests. CRUCIAL DIVERGENCE from the official ScaleAI main(): the official loop maps EVERY infra
// failure (pull fails, scripts missing, container error, output.json absent) to `eval_results[id]=False` — a
// FALSE 0. We refuse that: a real graded result (the container produced output.json with a `tests` array) → ok
// true/false; ANY infra failure → THROW, so the org marks the task SKIPPED, never a fake pass and never a false 0.
//
// Module is import-side-effect-free w.r.t. credentials: the Gemini provider is supplied by the org via
// ctx.provider, never constructed here — so `node -e import()` can exercise load()+oracle() with zero creds.

import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, cpSync, readdirSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { resolveRuntimeLayout } from "../components/runtime-paths.mjs";
import { loadSweTasks, sweReference } from "./harness-tasks.mjs";
import { dockerSafeName, ensureAmd64Emulation, sweGradePatch } from "./swe-verdict.mjs";
const require = createRequire(import.meta.url);
const { execFileSync, execSync } = require("node:child_process");

const RUNTIME_LAYOUT = resolveRuntimeLayout();
const CORE = RUNTIME_LAYOUT.coreDist;
const { tool } = await import(CORE);
const { HEAVY_RUNTIME_MIN_MS, heavyRuntimeMs } = await import("../components/heavy-runtime-policy.mjs");
const { patchTouchedPaths } = await import("../components/producer-proof-obligation.mjs");
const { selectSweTaskRuntimeContext } = await import("../components/swe-task-runtime-context.mjs");

// swebench-venv has BOTH `datasets` + the docker SDK installed (the dedicated harness env).
const PY = process.env.OMEGA_SWE_PYTHON || path.resolve(RUNTIME_LAYOUT.contextRoot, "swebench-venv/bin/python");
// The OFFICIAL ScaleAI Pro eval repo, cloned locally. Provides the per-instance run_scripts/ (run_script.sh +
// parser.py) and dockerfiles/ (base + instance, for ENV extraction) that the entryscript needs. The oracle
// THROWS (infra) if it is absent — it does NOT silently fall back to a fake pass.
const PRO_REPO = process.env.OMEGA_SWE_PRO_REPO || path.resolve(RUNTIME_LAYOUT.contextRoot, "swebench-pro-os");
const REPOS = process.env.OMEGA_SWE_REPOS || path.resolve(RUNTIME_LAYOUT.contextRoot, "swe-repos"); // member-facing source checkouts (read-only repo navigation)
const DOCKER_HOST = RUNTIME_LAYOUT.dockerHost;
const DOCKERHUB_USER = process.env.SWE_DOCKERHUB_USER || "jefzda"; // prebuilt images: jefzda/sweap-images:{tag}
// Pro images are linux/amd64; on Apple Silicon (arm64) docker must emulate. Mirror the official auto-detect.
const PLATFORM = process.env.SWE_DOCKER_PLATFORM || "linux/amd64";
// P31 amd64 emulation (swe-verdict.mjs ensureAmd64Emulation, shared with the grade so one probe serves both).
const ensureEmulation = () => ensureAmd64Emulation({ env: process.env, platform: PLATFORM, dockerHost: DOCKER_HOST });
// IMPORTANT (colima): the per-task workspace is BIND-MOUNTED into the eval container, so its host path MUST be
// inside a directory Colima actually mounts into the VM. The default profile mounts the user's home directory via
// virtiofs — a bind from /tmp silently exposes an EMPTY dir, so the entryscript would "not exist" inside the
// container (exit 127). We therefore root EVAL_DIR under the user's home. Override with SWE_EVAL_DIR if needed.
const EVAL_DIR = process.env.SWE_EVAL_DIR
  || path.resolve(RUNTIME_LAYOUT.runsRoot, ".swe-pro-eval");
function getContainerMemoryLimit(task) {
  if (process.env.SWE_PRO_CONTAINER_MEMORY) {
    return process.env.SWE_PRO_CONTAINER_MEMORY;
  }
  const idStr = String(task && task.id || "").toLowerCase();
  if (idStr.includes("openlibrary")) {
    return "12g";
  }
  return "8g";
}

// run_command (the member-facing in-image execution tool): builds/tests are SLOW, so the floor is generous (20min)
// but is still bounded by the per-task wall via the org. Override with OMEGA_SWE_EXEC_MS.
const SWE_EXEC_MS = heavyRuntimeMs(process.env.OMEGA_SWE_EXEC_MS, {
  benchmark: "swe",
  env: process.env,
  fallback: HEAVY_RUNTIME_MIN_MS,
  min: 30_000,
});
// Image-prune guard: a full-731 run pulls 731 unique multi-GB images; the oracle removes the CONTAINER but never the
// IMAGE, so disk grows monotonically until infra-fail. Default ON. Only ever prunes sweap-images (the eval images),
// never any other image / the agent's working state. Disable with OMEGA_SWE_PRUNE_IMAGES=0.
const SWE_PRUNE_IMAGES = process.env.OMEGA_SWE_PRUNE_IMAGES !== "0";
if (!existsSync(REPOS)) mkdirSync(REPOS, { recursive: true });
if (!existsSync(EVAL_DIR)) mkdirSync(EVAL_DIR, { recursive: true });

// The task catalog the member tools' runtime context (swe-task-runtime-context.mjs, an editable component) may rebind a
// tool to: only the fields run_command and the repo tools need (C3b 2b2). The hidden test ids, the setup command, the
// test files and the gold patch never reach that component.
const SWE_TOOL_CATALOG_FIELDS = Object.freeze(["id", "benchmark", "repo", "base", "_image"]);
let _runtimeTaskCatalog = null;
function runtimeTaskCatalog() {
  if (!_runtimeTaskCatalog) _runtimeTaskCatalog = load().map((task) => Object.fromEntries(SWE_TOOL_CATALOG_FIELDS.filter((k) => task[k] !== undefined).map((k) => [k, task[k]])));
  return _runtimeTaskCatalog;
}

// Full image reference for a task's prebuilt eval image: {user}/sweap-images:{dockerhub_tag}. SINGLE source of truth
// reused by run_command + the oracle + the prune guard, so they can never drift on the image name.
function imageRef(task) {
  return DOCKERHUB_USER + "/sweap-images:" + String(task && task._image || "");
}
// SAFETY-GATED prune of ONE instance's eval image. Only removes images whose ref contains "sweap-images" — it can
// NEVER touch a non-eval image, a base image (alpine/node/python), or any running container's working state. Best
// effort + fail-soft: a failed prune (e.g. image still referenced by a live container) just leaves the image, exactly
// as before this guard existed — it never throws into the oracle / a member. Returns true iff a removal was issued.
function pruneEvalImage(task) {
  if (!SWE_PRUNE_IMAGES) return false;
  const ref = imageRef(task);
  if (!/sweap-images/.test(ref) || !task || !task._image) return false; // guard: refuse anything not an eval image
  try {
    execFileSync("docker", ["image", "rm", "-f", ref], { env: { ...process.env, DOCKER_HOST }, timeout: 120_000, stdio: "ignore" });
    return true;
  } catch { return false; } // still referenced / already gone / docker down → leave it; never a false 0
}

// ── load() ───────────────────────────────────────────────────────────────────
// ── load() ───────────────────────────────────────────────────────────────────
// Load Pro instances via the swebench-venv `datasets` (harness-tasks.mjs loadSweTasks, C3b 2b2: the gate's pinned
// reference loader loads them the same way). Ground truth (_gold, _f2p/_p2p, _setup, _tests) is stashed INSIDE the task
// object by the loader and removed from it at load by task-reference.mjs; brief()/memberTools() never surface it.
// Default = ALL 731 (SWE_N may slice for testing).
export function load() {
  return loadSweTasks({ env: process.env, python: PY });
}

// clone repo@base (cached per repo+base) → a working dir members can read for navigation. The candidate is
// graded in docker by the oracle; this checkout exists only so members can list/grep/read the buggy source.
function prepRepo(task) {
  const dir = REPOS + "/" + String(task.id).replace(/[^A-Za-z0-9_.-]/g, "_");
  if (!existsSync(dir)) {
    if (!task.repo || !task.base) return existsSync(dir) ? dir : null;
    const cache = REPOS + "/_cache_" + task.repo.replace("/", "__");
    if (!existsSync(cache)) execSync(`git clone --quiet https://github.com/${task.repo}.git ${cache}`, { stdio: "ignore", timeout: 600000 });
    execSync(`cp -r ${cache} ${dir} && cd ${dir} && git checkout --quiet --force ${task.base} 2>/dev/null && git clean -qfd`, { stdio: "ignore", timeout: 180000 });
  }
  ensureRepoAtTaskBase(dir, task);
  return dir;
}

function ensureRepoAtTaskBase(dir, task) {
  if (!dir || !task || !task.base || !existsSync(path.join(dir, ".git"))) return;
  let head = "";
  let dirty = "";
  try { head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { timeout: 60_000 }).toString().trim(); } catch {}
  try { dirty = execFileSync("git", ["-C", dir, "status", "--porcelain"], { timeout: 60_000 }).toString(); } catch {}
  if (head === String(task.base).trim() && !dirty.trim()) return;
  execFileSync("git", ["-C", dir, "reset", "--hard", task.base], { timeout: 180_000, stdio: "ignore" });
  execFileSync("git", ["-C", dir, "checkout", "--quiet", "--force", task.base], { timeout: 180_000, stdio: "ignore" });
  execFileSync("git", ["-C", dir, "clean", "-qfd"], { timeout: 180_000, stdio: "ignore" });
}

export function patchPathStatus(task, patch) {
  const entries = patchPathEntries(patch);
  const paths = entries.length ? entries.map((e) => e.path).filter(Boolean) : patchTouchedPaths(patch);
  if (!paths.length) {
    return { ok: null, reason: "no touched paths in patch", paths, pathCount: 0, existing: [], missing: [] };
  }
  let dir = null;
  try { dir = prepRepo(task); } catch {}
  if (!dir) {
    return { ok: null, reason: "no repo checkout for path grounding", paths, pathCount: paths.length, existing: [], missing: [] };
  }
  const existing = [];
  const missing = [];
  const creates = [];
  for (const entry of entries.length ? entries : paths.map((p) => ({ path: p, requiredExistingPath: p, isCreate: false }))) {
    const rel = entry.requiredExistingPath || entry.path;
    const safe = safeRelPath(rel);
    if (!safe || !insideDir(dir, safe)) {
      missing.push(rel);
      continue;
    }
    const target = path.join(dir, safe);
    if (entry.isCreate && !entry.requiredExistingPath) {
      creates.push(safeRelPath(entry.path));
      continue;
    }
    if (existsSync(target)) existing.push(safe);
    else missing.push(safe);
  }
  const safeCreates = creates.filter(Boolean);
  const ok = missing.length === 0 && (existing.length > 0 || safeCreates.length > 0);
  return {
    ok,
    reason: missing.length ? "patch edits missing repo paths" : (existing.length ? "all edited patch paths exist in task checkout" : "patch creates only safe new files"),
    paths,
    pathCount: paths.length,
    existing,
    existingCount: existing.length,
    creates: safeCreates,
    createCount: safeCreates.length,
    missing,
    missingCount: missing.length,
  };
}

export function patchApplyStatus(task, patch) {
  const text = String(patch || "");
  if (!text.trim()) return { ok: null, reason: "empty patch" };
  let dir = null;
  try { dir = prepRepo(task); } catch (e) {
    return { ok: null, reason: "no clean repo checkout for apply check: " + String(e && e.message ? e.message : e).slice(0, 160) };
  }
  if (!dir) return { ok: null, reason: "no repo checkout for apply check" };
  try {
    execFileSync("git", ["-C", dir, "apply", "--check", "--whitespace=nowarn", "-"], { input: text, timeout: 180_000, maxBuffer: 2e7, stdio: ["pipe", "pipe", "pipe"] });
    return { ok: true, reason: "patch applies cleanly to task base", detail: "" };
  } catch (e) {
    const detail = String((e && e.stdout || "") + (e && e.stderr || e && e.message || "")).slice(0, 1200);
    return { ok: false, reason: "patch does not apply to task base", detail };
  }
}

function patchPathEntries(patch = "") {
  const entries = [];
  let oldPath = null;
  let sawOld = false;
  for (const line of String(patch || "").split("\n")) {
    const oldM = line.match(/^---\s+(.+?)\s*$/);
    if (oldM) {
      oldPath = normalizePatchHeaderPath(oldM[1]);
      sawOld = true;
      continue;
    }
    const newM = line.match(/^\+\+\+\s+(.+?)\s*$/);
    if (!newM || !sawOld) continue;
    const newPath = normalizePatchHeaderPath(newM[1]);
    const path = newPath || oldPath;
    if (path) {
      entries.push({
        oldPath,
        newPath,
        path,
        isCreate: !oldPath && !!newPath,
        isDelete: !!oldPath && !newPath,
        requiredExistingPath: oldPath || null,
      });
    }
    oldPath = null;
    sawOld = false;
  }
  return entries;
}

function normalizePatchHeaderPath(value) {
  const first = String(value || "").trim().split(/\s+/)[0];
  if (!first || first === "/dev/null") return null;
  const rel = first.replace(/^[ab]\//, "");
  if (!rel || rel === "/dev/null" || rel.includes("..") || rel.startsWith("/")) return null;
  return rel;
}

function safeRelPath(p) {
  const rel = String(p || "").replace(/^\/+/, "");
  if (!rel || rel.includes("\0")) return null;
  if (rel.split(/[\\/]+/).includes("..")) return null;
  return rel;
}

function insideDir(root, rel) {
  const rp = path.resolve(root);
  const fp = path.resolve(root, rel);
  return fp === rp || fp.startsWith(rp + path.sep);
}

export function existingPathInsideRepo(root, rel, { directory = false } = {}) {
  const safe = rel === "." ? "." : safeRelPath(rel);
  if (!safe || !insideDir(root, safe)) return null;
  try {
    const realRoot = realpathSync(root);
    const target = realpathSync(path.resolve(root, safe));
    if (target !== realRoot && !target.startsWith(realRoot + path.sep)) return null;
    const stat = statSync(target);
    if (directory ? !stat.isDirectory() : !stat.isFile()) return null;
    return target;
  } catch {
    return null;
  }
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let at = 0;
  while ((at = haystack.indexOf(needle, at)) !== -1) {
    count++;
    at += needle.length;
  }
  return count;
}

// ── Whitespace-tolerant unique anchor (patch-churn killer) ──────────────────────
// The dominant make_patch retry loop is "oldText found 0 times" from indentation/trailing-
// whitespace drift between what the model saw (read_file slice, its own reconstruction) and the
// real bytes. When the EXACT match fails, find a UNIQUE line-wise trim()-equal span and return
// the file's ACTUAL text for that span so the replacement edits real bytes. CONSERVATIVE:
// internal spacing must still match (only leading/trailing whitespace is forgiven), blank-only
// anchors are rejected, and >1 fuzzy hit returns the count without a span (never guess).
export function fuzzyUniqueSpan(original, oldText) {
  const oldLines = String(oldText ?? "").split("\n");
  const trimmedOld = oldLines.map((l) => l.trim());
  if (!trimmedOld.some((l) => l.length > 0)) return { found: 0 };
  const lines = String(original ?? "").split("\n");
  const n = oldLines.length;
  const hits = [];
  for (let i = 0; i + n <= lines.length; i++) {
    let match = true;
    for (let j = 0; j < n; j++) {
      if (lines[i + j].trim() !== trimmedOld[j]) { match = false; break; }
    }
    if (match) hits.push(i);
  }
  if (hits.length !== 1) return { found: hits.length };
  const at = hits[0];
  const actualText = lines.slice(at, at + n).join("\n");
  return { found: 1, line: at + 1, actualText };
}

// Re-indent the model's newText to the file's real indentation: swap the CLAIMED first-line
// indent prefix for the ACTUAL one on every line that carries the claimed prefix. Lines indented
// deeper keep their extra depth; lines that never had the prefix are left alone (safe no-op).
export function reindentReplacement(newText, claimedFirstLine, actualFirstLine) {
  const claimed = String(claimedFirstLine ?? "").match(/^[ \t]*/)[0];
  const actual = String(actualFirstLine ?? "").match(/^[ \t]*/)[0];
  if (claimed === actual) return String(newText ?? "");
  return String(newText ?? "")
    .split("\n")
    .map((l) => (l.startsWith(claimed) ? actual + l.slice(claimed.length) : l))
    .join("\n");
}

function queuePatch(ctx, patch, note, verified) {
  // Remember the member's latest WIP patch so run_command can auto-apply it when `patch` is
  // omitted (2026-07-03 review fix: the auto-apply used `git diff` on the HOST checkout, which
  // no member tool ever writes to — the extracted patch was always empty and members unknowingly
  // tested UNPATCHED code while the tool description promised their edits were applied).
  try { ctx.__lastQueuedPatch = String(patch); } catch {}
  if (typeof ctx.proposeCandidate !== "function") return null;
  try {
    return ctx.proposeCandidate({
      by: ctx.memberName || "swe-patch-tool",
      patch: String(patch),
      note,
      sweVerified: verified === true,   // mirrors tb2Verified: only a run_command-verified patch stands the society down
    });
  } catch (e) {
    return { accepted: false, error: String(e && e.message || e).slice(0, 160) };
  }
}

function resolveIidJS(parentDir, iid) {
  const exact = path.join(parentDir, iid);
  if (existsSync(exact)) {
    return exact;
  }
  if (existsSync(parentDir)) {
    for (const name of readdirSync(parentDir).sort()) {
      if (name.startsWith(iid)) {
        return path.join(parentDir, name);
      }
    }
  }
  return exact;
}

// ── memberTools(ctx) ───────────────────────────────────────────────────────────
// Repo read/grep/list + a "does my patch apply?" check. ctx may carry a `task` (the current task) so the tools
// operate on the right checkout; if absent, members must pass `instance_id`. propose_solution is NOT included
// here — the org owns that channel; these are the SOLVE tools. Members never get a tool that returns the gold
// patch or the hidden test list. NOTE: there is intentionally NO local "run the failing test" tool for Pro —
// Pro's tests live INSIDE the prebuilt image and run via per-repo runners (mocha/pytest/go/…) wired by the
// in-container before_repo_set_cmd; reproducing that outside the container is infeasible, and a plain local
// pytest would silently do the WRONG thing (a fake signal). We expose only an honest `check_patch_applies`.
export function memberTools(ctx) {
  ctx = ctx || {};
  const t = (ctx.tool) || tool; // allow the org to inject its own tool() if it wants tracing
  const taskContextFor = (instance_id, requiredFields) => selectSweTaskRuntimeContext({
    currentTask: ctx.task,
    instanceId: instance_id,
    loadTasks: runtimeTaskCatalog,
    requiredFields,
  });
  const dirFor = (instance_id) => {
    const binding = taskContextFor(instance_id, ["id", "repo", "base"]);
    const task = binding && binding.task;
    const id = task && task.id;
    if (!id) return null;
    try { return prepRepo(task); } catch { const d = REPOS + "/" + String(id).replace(/[^A-Za-z0-9_.-]/g, "_"); return existsSync(d) ? d : null; }
  };
  return [
    t({
      name: "list_dir",
      description: "List files in a repo subdirectory of the CURRENT SWE task's checkout (buggy commit). Pass `path` relative to repo root (default repo root).",
      inputSchema: { path: "string", instance_id: "string" },
      execute: async ({ path, instance_id }) => {
        const dir = dirFor(instance_id); if (!dir) return { error: "no repo checkout for this task" };
        const target = existingPathInsideRepo(dir, path || ".", { directory: true });
        if (!target) return { error: "bad path; use a repo-relative directory" };
        try {
          const files = readdirSync(target, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 100)
            .map((entry) => entry.name + (entry.isDirectory() ? "/" : ""));
          return { files: files.join("\n") };
        }
        catch { return { error: "bad path" }; }
      },
    }),
    t({
      name: "grep",
      description: "Search the repo for a pattern (function/class/text) across source files in the CURRENT SWE task's checkout.",
      inputSchema: { pattern: "string", instance_id: "string" },
      execute: async ({ pattern, instance_id }) => {
        const dir = dirFor(instance_id); if (!dir) return { error: "no repo checkout for this task" };
        const needle = String(pattern || "");
        if (!needle) return { hits: "(none)" };
        try {
          const output = execFileSync("git", ["-C", dir, "grep", "-n", "-I", "-e", needle, "--", "."], { timeout: 30000, maxBuffer: 5e6 }).toString();
          return { hits: output.split("\n").slice(0, 40).join("\n").slice(0, 4000) };
        }
        catch { return { hits: "(none)" }; }
      },
    }),
    t({
      name: "read_file",
      description: "Read a file from the CURRENT SWE task's checkout (optionally a line range start:end, e.g. '100:160').",
      inputSchema: { path: "string", range: "string", instance_id: "string" },
      execute: async ({ path, range, instance_id }) => {
        const dir = dirFor(instance_id); if (!dir) return { error: "no repo checkout for this task" };
        const target = existingPathInsideRepo(dir, path);
        if (!target) return { error: "bad path; use a repo-relative file" };
        try {
          let txt = readFileSync(target, "utf8");
          const m = (range || "").match(/(\d+):(\d+)/);
          if (m) txt = txt.split("\n").slice(+m[1] - 1, +m[2]).join("\n");
          return { content: txt.slice(0, 8000) };
        } catch { return { error: "cannot read " + path }; }
      },
    }),
    t({
      name: "make_patch",
      description: "Create a valid unified diff by replacing ONE exact oldText occurrence in a source file with newText. It runs git diff, checks git apply --check, and queues the patch for the oracle when clean. Use this instead of hand-writing @@ hunks when you know the exact edit.",
      inputSchema: { path: "string", oldText: "string", newText: "string", instance_id: "string" },
      execute: async ({ path: relPath, oldText, newText, instance_id }) => {
        const dir = dirFor(instance_id); if (!dir) return { error: "no repo checkout for this task" };
        const rel = safeRelPath(relPath);
        if (!rel || !insideDir(dir, rel)) return { error: "bad path; use a repo-relative source path" };
        const originalFile = path.join(dir, rel);
        let original = "";
        try { original = readFileSync(originalFile, "utf8"); }
        catch { return { error: "cannot read " + rel }; }
        let oldS = String(oldText ?? "");
        let newS = String(newText ?? "");
        const occurrences = countOccurrences(original, oldS);
        if (!oldS) return { applied: false, detail: "oldText is empty; provide the exact source text to replace" };
        let fuzzyMatched = false;
        if (occurrences === 0) {
          // Whitespace-tolerant rescue: a UNIQUE trim()-equal span means the model had the right
          // code but the wrong indentation/trailing whitespace (the dominant retry-churn cause).
          // Swap in the file's ACTUAL bytes as the anchor and re-indent the replacement to match.
          const fuzzy = fuzzyUniqueSpan(original, oldS);
          // The line-aligned span is unique, but the RAW-substring replace below targets the first
          // substring occurrence — which could fall EARLIER (mid-line / prefix of a longer line).
          // Only adopt the fuzzy anchor if its actual text is ALSO a unique raw substring, so the
          // edit lands exactly where the fuzzy match found it.
          if (fuzzy.found === 1 && countOccurrences(original, fuzzy.actualText) === 1) {
            newS = reindentReplacement(newS, oldS.split("\n").find((l) => l.trim().length > 0) || "", fuzzy.actualText.split("\n").find((l) => l.trim().length > 0) || "");
            oldS = fuzzy.actualText;
            fuzzyMatched = true;
          }
        }
        if (!fuzzyMatched && occurrences !== 1) {
          return {
            applied: false,
            detail: "oldText must occur exactly once in " + rel + "; found " + occurrences + (occurrences === 0 ? " (no exact match, and no unique whitespace-tolerant match either — re-read the file and copy the EXACT current text)" : "") + ". Include more surrounding context or use check_patch_applies with a full diff.",
            occurrenceCount: occurrences,
          };
        }
        const work = dir + "__mkpatch_" + Date.now() + "_" + Math.random().toString(36).slice(2);
        try {
          cpSync(dir, work, { recursive: true });
          const target = path.join(work, rel);
          if (!insideDir(work, rel)) return { error: "bad path after copy" };
          // Function replacer, NOT a string: a string replacement interprets $$, $&, $`, $' in newS
          // (bash $'...', Makefile $$, regex $&), silently corrupting the file. Insert newS verbatim.
          writeFileSync(target, original.replace(oldS, () => newS));
          const patch = execFileSync("git", ["-C", work, "diff", "--no-ext-diff", "--", rel], { timeout: 180000, maxBuffer: 2e7 }).toString();
          if (!patch.trim()) return { applied: false, detail: "replacement produced no diff" };
          try {
            execFileSync("git", ["-C", dir, "apply", "--check", "--whitespace=nowarn", "-"], { input: patch, timeout: 180000, maxBuffer: 2e7 });
          } catch (e) {
            const detail = String((e.stdout || "") + (e.stderr || e.message || "")).slice(0, 800);
            return { applied: false, detail: "generated patch did NOT apply: " + detail, patch: patch.slice(0, 20000) };
          }
          const queued = queuePatch(ctx, patch, "fallback-queued after make_patch (APPLIES only, not verified)");
          return {
            applied: true,
            ...(fuzzyMatched ? { fuzzyMatched: true } : {}),
            detail: (fuzzyMatched ? "oldText matched via whitespace-tolerant fallback (your indentation was off; the file's real bytes were used). " : "") + "patch APPLIES cleanly (git apply --check) — but applying is NOT fixing. It is queued only as a FALLBACK.",
            patch: patch.slice(0, 20000),
            candidateQueued: !!(queued && queued.accepted),
            candidateCount: queued && queued.candidateCount,
            duplicate: !!(queued && queued.duplicate),
            verified: false,
            next: "NOT verified yet. Now call run_command with THIS patch to reproduce the bug and run the repo's relevant tests — iterate until they PASS (exit 0). Only a run_command-verified patch reliably resolves the task.",
          };
        } catch (e) {
          return { error: "make_patch infra error: " + String(e && e.message).slice(0, 160) };
        } finally {
          try { rmSync(work, { recursive: true, force: true }); } catch {}
        }
      },
    }),
    t({
      name: "check_patch_applies",
      description: "Sanity-check that your CANDIDATE unified-diff patch APPLIES cleanly on the buggy checkout (in a throwaway copy) with `git apply`. Returns { applied: true/false, detail }. This does NOT run the hidden tests (those live inside the official docker image and judge you in the oracle); it only catches malformed diffs / wrong paths BEFORE you propose. Use it to make sure your @@ hunks and a/ b/ paths are valid.",
      inputSchema: { patch: "string", instance_id: "string" },
      execute: async ({ patch, instance_id }) => {
        const dir = dirFor(instance_id); if (!dir) return { error: "no repo checkout for this task" };
        if (!patch || !String(patch).trim()) return { applied: false, detail: "empty patch" };
        const work = dir + "__chk_" + Date.now();
        try {
          execSync(`cp -r ${dir} ${work}`, { stdio: "ignore", timeout: 180000 });
          // The candidate diff is written to a SIBLING file OUTSIDE the work tree, so `git add -A`
          // in the work copy can't stage it and pollute the regenerated diff.
          const candFile = work + ".cand.diff";
          writeFileSync(candFile, String(patch));
          let detail = "";
          let applied = true;
          let normalized = false;
          let effectivePatch = String(patch);
          try { execFileSync("git", ["-C", work, "apply", "--check", "--whitespace=nowarn", candFile], { timeout: 180000, maxBuffer: 2e7, stdio: ["pipe", "pipe", "pipe"] }); }
          catch (e) { applied = false; detail = String((e.stdout || "") + (e.stderr || e.message || "")).slice(0, 600); }
          if (!applied) {
            // NORMALIZATION RESCUE: hand-written @@ hunks routinely fail on miscounted line COUNTS
            // while the edit itself is sound. `--recount` recomputes the counts from the hunk body
            // but STILL requires the full context lines to match at the stated location — so it fixes
            // the count typo WITHOUT the wrong-location risk that context reduction (-C1) would add.
            // We then re-derive a clean diff (INCLUDING any new files the patch created) and re-check
            // it strictly against the pristine checkout. REJECT if git reports a fuzzy/offset/reduced
            // application — those signatures mean the hunk anchored somewhere other than intended.
            try {
              // combined stdout+stderr (the "Context reduced" warnings are on stderr).
              const applyOut = execSync(`git -C ${work} apply --recount --whitespace=nowarn ${candFile} 2>&1`, { timeout: 180000, maxBuffer: 2e7 }).toString();
              const suspicious = /Context reduced|with fuzz|applied.*offset|while searching for/i.test(applyOut);
              if (suspicious) throw new Error("normalization anchored imprecisely: " + applyOut.slice(0, 200));
              // Stage everything so NEW files created by the patch appear in the regenerated diff
              // (the work copy is a fresh clean checkout, so --cached == exactly the patch's effect).
              execFileSync("git", ["-C", work, "add", "-A"], { timeout: 180000, maxBuffer: 2e7 });
              const regenerated = execFileSync("git", ["-C", work, "diff", "--cached", "--no-ext-diff"], { timeout: 180000, maxBuffer: 2e7 }).toString();
              if (regenerated.trim()) {
                execFileSync("git", ["-C", dir, "apply", "--check", "--whitespace=nowarn", "-"], { input: regenerated, timeout: 180000, maxBuffer: 2e7 });
                effectivePatch = regenerated;
                applied = true;
                normalized = true;
              }
            } catch {}
          }
          let queued = applied ? queuePatch(ctx, effectivePatch, "fallback-queued after check_patch_applies (APPLIES only, not verified)" + (normalized ? " [normalized from a miscounted hand-written diff]" : "")) : null;
          return applied
            ? {
                applied: true,
                // The NORMALIZED patch is what got queued; the member should test it by calling
                // run_command with `patch` OMITTED (auto-applies the queued patch) rather than
                // re-pasting a possibly-large diff — so we do NOT hand back a truncated normalizedPatch
                // with a "use THAT" instruction (that truncation was corrupting large diffs).
                ...(normalized ? { normalized: true } : {}),
                detail: (normalized ? "your diff had miscounted @@ hunks; it was NORMALIZED to a clean equivalent and QUEUED (test it via run_command with `patch` omitted — do not re-paste it). " : "") + "patch APPLIES cleanly (git apply --check) — applying is NOT fixing. Queued only as a FALLBACK.",
                candidateQueued: !!(queued && queued.accepted),
                candidateCount: queued && queued.candidateCount,
                duplicate: !!(queued && queued.duplicate),
                verified: false,
                next: "NOT verified yet. Now call run_command with THIS patch to reproduce the bug and run the repo's relevant tests — iterate until they PASS (exit 0). Only a run_command-verified patch reliably resolves the task.",
              }
            : { applied: false, detail: "patch did NOT apply: " + detail + " — fix the diff (paths relative to repo root, valid @@ hunks)." };
        } catch (e) {
          return { error: "check infra error (only a hint; the oracle is authoritative): " + String(e && e.message).slice(0, 120) };
        } finally {
          try { rmSync(work, { recursive: true, force: true }); } catch {}
          try { rmSync(work + ".cand.diff", { force: true }); } catch {}
        }
      },
    }),
    // run_command — the CLOSED-LOOP unblocker. Runs the member's OWN bash command INSIDE this instance's prebuilt
    // eval image (jefzda/sweap-images:{dockerhub_tag}, linux/amd64) with the repo at base_commit AND the member's
    // CURRENT WIP `patch` applied (via the SAME git-apply the oracle uses). Lets the agent reproduce the bug, build,
    // and run the repo's OWN tests to CONFIRM a fix BEFORE final submission — the difference between solving and
    // blind-guessing. Mirrors the tb2 terminal_exec contract (command + optional stdin → {exitCode,stdout,stderr}),
    // but for the SWE instance image. HELD-OUT INTEGRITY: this tool NEVER reads task._gold / task._f2p / task._p2p,
    // and NEVER auto-runs or reveals the hidden fail_to_pass/pass_to_pass test NAMES — the member runs ITS OWN
    // commands. (The hidden ids live only on the task object the oracle reads; nothing here surfaces them.)
    t({
      name: "run_command",
      description: "Run a bash command INSIDE this SWE task's real prebuilt environment (the official docker image), at the buggy base commit. If `patch` is omitted, your MOST RECENTLY QUEUED patch (from make_patch or check_patch_applies) is applied first; if you have no local queued patch, the society's current best committee patch may be applied. There is no persistent workspace, so to test a NEW combination of edits pass the full unified diff explicitly via `patch`. Pass `patch: 'NONE'` to run on the clean, unpatched buggy base code. Use it to REPRODUCE the bug, build, and run the repo's OWN test files to confirm your fix BEFORE you propose. Returns {exitCode, stdout, stderr}.",
      inputSchema: { command: "string", patch: "string", stdin: "string", timeoutMs: "number", instance_id: "string" },
      execute: async ({ command, patch, stdin, timeoutMs, instance_id }) => {
        const binding = taskContextFor(instance_id, ["id", "repo", "base", "_image"]);
        const task = binding && binding.task;
        const id = task && task.id;
        if (!task || !task._image) return {
          ok: false,
          error: "no SWE task context for run_command (need the current task's image)",
          context: {
            protocol: binding && binding.protocol,
            requestedInstanceId: binding && binding.requestedInstanceId,
            taskId: binding && binding.taskId,
            currentTaskId: binding && binding.currentTaskId,
            ignoredInstanceId: !!(binding && binding.ignoredInstanceId),
            rehydrated: !!(binding && binding.rehydrated),
            missing: binding && binding.missing,
            reason: binding && binding.reason,
          },
        };
        const cmd = String(command || "").trim();
        if (!cmd) return { ok: false, error: "command is empty; pass a bash command to run in the image" };
        if (!existsSync(PRO_REPO)) return { ok: false, error: "SWE eval repo missing at " + PRO_REPO + " (infra) — run_command needs the per-instance dockerfiles" };
        // EXPLICIT member timeout is honored (small floor, capped at the heavy budget) —
        // 2026-07-03 review fix: heavyRuntimeMs raised EVERY explicit timeout to the 6h floor
        // on a SYNCHRONOUS execFileSync, so one hung `make test` froze the whole society
        // process (walls, drains, all members) for 6 hours. Only the DEFAULT uses the floor.
        // 2026-07-05 committee fix: runtime-timebox injects the delegate's REMAINING wall into
        // timeoutMs. Do not re-raise a near-deadline call to 30s, or the task-cell wave cannot yield.
        const _explicitMs = Number(timeoutMs);
        const _explicitFloorMs = Math.max(1000, Number(process.env.OMEGA_SWE_EXPLICIT_TIMEOUT_FLOOR_MS || 5000));
        let timeout = Number.isFinite(_explicitMs) && _explicitMs > 0
          ? Math.min(Math.max(_explicitFloorMs, _explicitMs), SWE_EXEC_MS)
          : SWE_EXEC_MS;
        ensureEmulation();
        const runId = "omega-swe-exec-" + String(task.id).replace(/[^A-Za-z0-9]/g, "_") + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
        const cname = dockerSafeName(runId);
        const workRoot = EVAL_DIR + "/" + runId;
        const workspace = workRoot + "/workspace";
        try {
          mkdirSync(workspace, { recursive: true });
          // Build the ENV-export + apply-patch prelude EXACTLY like the oracle's entryscript (ENV lines from the
          // base+instance dockerfiles → exports; cd /app; checkout base; git apply the WIP patch), then run the
          // MEMBER's command. We do NOT run run_script.sh / parser.py here — only the agent's own command.
          const envExports = (() => {
            const lines = [];
            for (const kind of ["base_dockerfile", "instance_dockerfile"]) {
              const parentDir = path.join(PRO_REPO, "dockerfiles", kind);
              const resolvedDir = resolveIidJS(parentDir, task.id);
              const df = path.join(resolvedDir, "Dockerfile");
              try {
                for (const l of readFileSync(df, "utf8").split("\n")) {
                  const s = l.trim();
                  if (s.startsWith("ENV")) lines.push(s.replace(/^ENV/, "export"));
                }
              } catch {}
            }
            return lines.join("\n");
          })();
          // If `patch` is omitted (undefined), auto-apply the member's most recently QUEUED patch
          // (make_patch/check_patch_applies stash it on ctx). The old auto-extract diffed the HOST
          // checkout, which no member tool writes to — always empty, so members silently tested
          // unpatched code. Host git-diff stays as a last-resort fallback for any direct edits.
          let activePatch = patch;
          let patchSource = "explicit"; // did the member pass `patch`, or did we auto-apply a queued one?
          if (activePatch === undefined || activePatch === null) {
            if (ctx.__lastQueuedPatch && String(ctx.__lastQueuedPatch).trim()) {
              activePatch = String(ctx.__lastQueuedPatch);
              patchSource = "queued"; // a patch from a PRIOR make_patch/check_patch — surface this so a
                                      // reseeded/fresh-started member isn't misled into thinking it ran clean
            } else if (typeof ctx.latestCandidatePatch === "function") {
              try {
                const committeePatch = ctx.latestCandidatePatch();
                if (committeePatch && String(committeePatch).trim()) {
                  activePatch = String(committeePatch);
                  patchSource = "committee";
                }
              } catch {}
            }
            if (activePatch === undefined || activePatch === null || !String(activePatch).trim()) {
              patchSource = "workspace";
              const dir = dirFor(id);
              if (dir) {
                try {
                  activePatch = execFileSync("git", ["-C", dir, "diff", "--no-ext-diff"], { timeout: 180000, maxBuffer: 2e7 }).toString();
                } catch (e) {
                  console.log("[run_command] failed to auto-extract workspace patch: " + e.message);
                }
              }
            } else {
              // Keep the selected queued/committee patch as-is.
            }
          }
          if (activePatch === "NONE") {
            activePatch = "";
          }
          // Keep the patch BYTE-FAITHFUL: do NOT .trim() (that strips the trailing newline the final hunk line needs,
          // which makes git report "corrupt patch at line N"). Only ensure a single trailing newline.
          const hasPatch = String(activePatch || "").trim().length > 0;
          const wip = hasPatch ? (String(activePatch).endsWith("\n") ? String(activePatch) : String(activePatch) + "\n") : "";
          if (hasPatch) writeFileSync(workspace + "/patch.diff", wip);
          // The agent's command, run after the env+checkout+patch prelude. The patch is OPTIONAL: if it doesn't apply
          // we surface that (non-zero) rather than silently running on unpatched code, so the agent isn't misled.
          writeFileSync(workspace + "/__cmd.sh", String.raw`
` + envExports + String.raw`
cd /app
git reset --hard ` + task.base + String.raw` >/dev/null 2>&1 || true
git checkout ` + task.base + String.raw` >/dev/null 2>&1 || true
` + (hasPatch ? String.raw`if ! git apply -v /workspace/patch.diff; then echo "[run_command] WIP patch FAILED to apply (running would use unpatched code) — fix the diff" >&2; exit 3; fi
` : ``) + String.raw`bash /workspace/__inner.sh
`);
          // Inner script holds the member's literal command so we never have to shell-quote it through docker.
          writeFileSync(workspace + "/__inner.sh", cmd + "\n");
          const args = [
            "run", "--rm", "--name", cname,
            "--platform", PLATFORM,
            "-v", path.resolve(workspace) + ":/workspace:rw",
            "-m", getContainerMemoryLimit(task),
            "--label", "omega.kind=swe-pro-exec", "--label", "omega.task=" + String(task.id),
          ];
          if (stdin != null) args.push("-i");
          args.push("--entrypoint", "/bin/bash", imageRef(task), "/workspace/__cmd.sh");
          let exitCode = 0, stdout = "", stderr = "";
          try {
            const r = execFileSync("docker", args, {
              env: { ...process.env, DOCKER_HOST },
              input: stdin != null ? String(stdin) : undefined,
              timeout, maxBuffer: 5e7,
            });
            stdout = r.toString();
          } catch (e) {
            exitCode = typeof e.status === "number" ? e.status : 1;
            stdout = (e.stdout ? e.stdout.toString() : "");
            stderr = (e.stderr ? e.stderr.toString() : "") || (e.killed ? "[run_command] timed out after " + timeout + "ms" : String(e.message || "").slice(0, 200));
            try { execFileSync("docker", ["rm", "-f", cname], { env: { ...process.env, DOCKER_HOST }, timeout: 20_000, stdio: "ignore" }); } catch {}
          }
          // Head+tail truncation: test runners print the failure summary at the END —
          // head-only truncation cut exactly the signal members iterate against.
          const cap = Math.max(4_000, Number(process.env.OMEGA_SWE_RUN_OUTPUT_CAP || 30_000));
          const trunc = (s) => {
            s = String(s || "");
            if (s.length <= cap) return s;
            const head = Math.floor(cap * 0.4), tail = cap - head;
            return s.slice(0, head) + "\n…[truncated " + (s.length - cap) + " chars]…\n" + s.slice(-tail);
          };
          const patchApplied = hasPatch ? exitCode !== 3 : null;
          // VERIFIED-FIX SIGNAL — a patch is VERIFIED only if the member actually RAN A TEST RUNNER with the patch
          // applied and it PASSED. Root cause (deep trace): the old gate set verified on ANY exit-0 command, so agents
          // ran no-op or base-only commands (e.g. a narrow test that already passes on unpatched code) that exit 0,
          // got a FALSE GREEN, and iterated hundreds of times against it while the hidden fail_to_pass test stayed red.
          // Now require: exit 0 + patch applied + the output shows a real test runner executed tests (pytest/go test/
          // jest/mocha/unittest/cargo/…) + NO build/compile/import failure. This makes 'verified' correlate with
          // 'a test actually passed on the patched code', not 'my command happened to exit 0'.
          const _out = String(stdout || "") + "\n" + String(stderr || "");
          // A genuine test-runner PASS line (exit 0 already implies the runner didn't report a failure — runners exit
          // nonzero on a failing test — so we only need proof a test actually RAN).
          const _ranTests = /(\b\d+\s+passed\b|=== RUN|\bok\s+\S+\s+[\d.]+s|\d+\s+passing\b|\bOK\s*\(\d|test result:\s*ok|Ran\s+\d+\s+tests?\b|\bTests?:\s+\d|✓)/i.test(_out);
          // Unambiguous build/compile/import breaks that can slip through with a 0 exit (belt-and-suspenders).
          const _buildBroke = /(build failed|cannot find (package|module)|undefined:\s|SyntaxError|ImportError|ModuleNotFoundError|compilation failed|NO_TESTS_FOUND|no tests ran|panic:\s)/i.test(_out);
          const verifiedFix = hasPatch && exitCode === 0 && patchApplied === true && _ranTests && !_buildBroke;
          let queued = null;
          if (verifiedFix) queued = queuePatch(ctx, wip, "run_command-verified: patch applied and the member's command passed (exit 0) in the real image", true);
          const candidateQueued = !!(queued && queued.accepted);
          return {
            exitCode, stdout: trunc(stdout), stderr: trunc(stderr), patchApplied,
            verified: verifiedFix,
            candidateQueued,
            candidateCount: Number(queued && queued.candidateCount) || 0,
            duplicate: !!(queued && queued.duplicate),
            sweVerified: verifiedFix && candidateQueued,
            ...(binding.ignoredInstanceId ? { ignoredInstanceId: binding.requestedInstanceId, taskId: binding.taskId } : {}),
            ...(binding.rehydrated ? { runtimeContextRehydrated: true } : {}),
            // Tell the member WHICH code it actually ran: an auto-applied queued patch (from an
            // EARLIER attempt) is NOT the clean base — a reseeded member that wanted to reproduce on
            // the unpatched code must pass patch:'NONE' explicitly.
            ...(hasPatch && patchSource === "queued" ? { ranWithQueuedPatchFromEarlierAttempt: true } : {}),
            ...(hasPatch && patchSource === "committee" ? { ranWithCommitteePatch: true } : {}),
            next: verifiedFix
              ? "VERIFIED: a real test runner PASSED with your patch applied → queued as a VERIFIED candidate. Submit THIS exact patch via propose_solution({patch})."
              : (hasPatch
                  ? (((patchSource === "queued" ? "NOTE: `patch` was omitted, so a patch QUEUED BY AN EARLIER ATTEMPT was applied (this is NOT the clean base — pass patch:'NONE' if you meant to reproduce on unpatched code). " : "") + (patchSource === "committee" ? "NOTE: `patch` was omitted and you had no local queued patch, so the society's current best committee patch was applied. Pass patch:'NONE' for clean base or pass an explicit diff for a different candidate. " : "")) + "NOT verified. A patch that merely applies or a command that just exits 0 is NOT a fix — you must RUN THE REPO'S ACTUAL TEST SUITE (e.g. `pytest -x path/to/tests`, `go test ./...`, `npm test`) with your patch and see real tests PASS. Critically: first run that test command WITHOUT your patch to confirm it FAILS (reproduces the bug), then WITH your patch to confirm it now PASSES — a test that passes on the unpatched code proves nothing. Revise and re-run until a real test flips fail→pass.")
                  : "Ran on UNPATCHED code (baseline). Good — note which test/behavior FAILS now; your fix must make that same test PASS. Run the repo's real test suite, not a narrow no-op."),
          };
        } catch (e) {
          return { ok: false, error: "run_command infra error: " + String(e && e.message).slice(0, 200) };
        } finally {
          try { rmSync(workRoot, { recursive: true, force: true }); } catch {}
        }
      },
    }),
  ];
}

// ── brief(task) ────────────────────────────────────────────────────────────────
// Benchmark-aware member instruction. Tells members WHAT to produce (a unified diff that fixes the issue) and
// HOW to submit it (propose_solution({patch})). Reads ONLY visible task text fields — never gold / tests / f2p contents.
export function brief(task) {
  const req = String(task.requirements || "").trim();
  const iface = String(task.interface || "").trim();
  const lines = [
    `SWE-bench Pro task ${task.id} — repo ${task.repo}, checked out at the BUGGY commit ${task.base}.`,
    ``,
    `ISSUE / PROBLEM STATEMENT:`,
    task.problem,
  ];
  if (req) lines.push(``, `REQUIREMENTS:`, req);
  if (iface) lines.push(
    ``,
    `REQUIRED INTERFACE — TREAT AS A HARD CONTRACT (the hidden tests import/call these EXACT symbols; if your patch`,
    `does not create/rename them with these EXACT names & signatures, every hidden test fails on import even if your`,
    `logic is right):`,
    iface,
  );
  lines.push(
    ``,
    `YOUR JOB: produce a MINIMAL unified-diff patch (git diff format) that fixes this issue in the SOURCE — and`,
    `VERIFY it works in the REAL environment BEFORE you submit (you have a live container, not just a guess).`,
    `  0. If a REQUIRED INTERFACE is listed above, grep the repo for each named symbol FIRST — the hidden tests will`,
    `     import exactly those names; make your patch define/rename them precisely (this is the #1 silent failure).`,
    `  1. LOCALIZE: use list_dir / grep / read_file to find the root cause (paths relative to repo root). VERIFY the`,
    `     file you intend to edit actually EXISTS (read_file it) — never patch a path you have not confirmed exists.`,
    `  2. REPRODUCE: use run_command({command}) to run the buggy code in the task's real docker image and SEE the`,
    `     failure first — e.g. run the repo's OWN relevant test file, or a small script that triggers the bug.`,
    `  3. FIX: write the smallest correct source change. Do NOT modify or add tests — a hidden test suite judges you.`,
    `     Build the diff with make_patch({path, oldText, newText}) for exact edits, or hand-write a valid unified diff.`,
    `     COMPILE FIRST: before testing, run_command a build with your patch (go build ./... | python -c 'import <mod>' |`,
    `     tsc --noEmit | cargo build). A patch that does not COMPILE (unused import, deleted method still called,`,
    `     bad syntax) fails EVERY hidden test — this is a top cause of 0-score submissions. Never submit an uncompilable`,
    `     patch; if the build breaks, your change is wrong or incomplete — fix it.`,
    `  4. CONFIRM via a REAL fail→pass transition (the step that separates solving from guessing):`,
    `     a. FIRST run the repo's actual test suite for the affected area WITHOUT your patch — e.g. run_command({command:"pytest -x path/to/test_X.py"}) — and see the relevant test FAIL. A test that already passes on the`,
    `        unpatched code is the WRONG test — it proves nothing about your fix. Find/run one that actually fails now.`,
    `     b. THEN run_command({command:"<same test cmd>", patch:"<your diff>"}) and confirm that SAME test now PASSES.`,
    `     Use the repo's own broad runner (pytest / go test ./... / npm test / mocha / cargo test), not a one-line`,
    `     script. Iterate 3–4 until a real test flips fail→pass. Only a run_command that ran a real test runner and`,
    `     passed marks your patch VERIFIED — exit-0 on a no-op command does NOT.`,
    `  • check_patch_applies({patch}) only confirms the diff APPLIES (format/paths) — it does NOT run tests; use`,
    `    run_command for the real pass/fail signal. A patch that merely applies is NOT yet verified.`,
    `  • The patch MUST be a valid unified diff: \`--- a/<path>\`, \`+++ b/<path>\`, and \`@@ ... @@\` hunks.`,
    ``,
    `SUBMIT (only after run_command shows your fix works) via: propose_solution({ patch: "<your full unified diff>" }).`,
    `An EXECUTION-GROUNDED oracle (the OFFICIAL SWE-bench Pro docker harness) will pull this task's prebuilt`,
    `image, apply your patch, and run the issue's hidden fail_to_pass + pass_to_pass tests inside the container.`,
    `You are resolved ONLY if every one of those tests passes — propose your BEST single patch.`,
  );
  return lines.join("\n");
}

const _latestPatch = (candidates) => [...(candidates || [])].reverse().find((c) => c && c.patch != null && String(c.patch).trim());

// GRADE THE BEST PATCH, NOT THE LAST. Deep root-cause trace: the society frequently does a good early fix then
// REGRESSES to a trivial / wrong-file / build-breaking patch (vuls: 83-line real fix → 12-line unused-import compile
// error; teleport: 215-line multi-file → 13-line), and grading _latestPatch threw the good work away. Preference:
//   1. the most recent run_command-VERIFIED patch (sweVerified===true: a test actually passed on the patched code),
//   2. else the most SUBSTANTIVE real source edit (multi-hunk, multi-file) — never let a 1-line import no-op that
//      regressed a real fix become the graded patch,
//   3. else the literal last patch (back-compat when nothing distinguishes them).
const _patchText = (c) => (c && c.patch != null && String(c.patch).trim()) ? String(c.patch) : "";
const _substScore = (patch) => {
  const addedLines = (patch.match(/^\+(?!\+\+ )/gm) || []).length;   // added source lines (exclude the +++ header)
  const files = (patch.match(/^\+\+\+ /gm) || []).length;           // files touched
  const hunks = (patch.match(/^@@ /gm) || []).length;               // change hunks
  return addedLines + files * 3 + hunks * 2;
};
const _bestPatch = (candidates) => {
  const cs = (candidates || []).filter((c) => _patchText(c).trim().length > 0);
  if (!cs.length) return undefined;
  const verified = [...cs].reverse().find((c) => c.sweVerified === true);   // 1
  if (verified) return verified;
  // 2. Fallback if no verified candidate: find the most recent candidate that is substantive
  // (score >= maxScore * 0.3 or score >= 5), rejecting true regressions but preserving minimal refinements.
  const scores = cs.map((c) => _substScore(_patchText(c)));
  const maxScore = Math.max(...scores);
  for (let i = cs.length - 1; i >= 0; i--) {
    if (scores[i] >= maxScore * 0.3 || scores[i] >= 5) {
      return cs[i];
    }
  }
  // 3. Fallback to the one with the absolute highest score if nothing matches the threshold
  let best = cs[cs.length - 1], bestScore = -1;
  for (let i = 0; i < cs.length; i++) {
    if (scores[i] > bestScore) { bestScore = scores[i]; best = cs[i]; }
  }
  return best;
};

// ── oracle(task, candidates, options) ───────────────────────────────────────────
// THE REAL execution-grounded verifier: sweGradePatch (swe-verdict.mjs, C3b 2b2) runs the vendored Python driver
// (swe-pro-driver.mjs) that reproduces the OFFICIAL ScaleAI `eval_with_docker` flow:
//   1. pulls jefzda/sweap-images:{_image} (platform linux/amd64),
//   2. builds the official entryscript (ENV exports from base+instance dockerfiles; cd /app; git reset/checkout
//      {base}; git apply -v patch.diff; LAST line of before_repo_set_cmd; bash run_script.sh {tests}; parser.py),
//   3. runs the container (entrypoint /bin/bash, mounting a fresh /workspace),
//   4. reads /workspace/output.json and grades (f2p | p2p) ⊆ {PASSED tests}.
//   graded → { ok }  (a LEGITIMATE result; "patch didn't apply" lands here as ok:false)
//   infra  → THROW   (no docker / image pull failed / no output.json / the pro repo or its scripts are missing →
//                     org marks SKIPPED, never a false 0)
// `task` is the oracle router's graded view: the hidden test ids, test files and setup command come from the runner's
// reference holder (task-reference.mjs strips them from every task object at load). The promote gate's pinned harness
// grader runs the same sweGradePatch on the patch recorded here (options.recordGraded). Never reads task._gold.
export async function oracle(task, candidates, options = {}) {
  const p = _bestPatch(candidates);
  if (!p) return { ok: false, reason: "no patch proposed yet (propose_solution with `patch`)", officialAligned: true, officialMetric: "swe-bench-pro-resolved" };
  const recordGraded = typeof options.recordGraded === "function" ? options.recordGraded : null;
  const artifact = { kind: "patch", patch: String(_patchText(p)) };
  // PRUNE GUARD: after this instance is graded (PASS, FAIL, or an infra THROW), reclaim its multi-GB eval image so a
  // full-731 run can't fill disk. Safe (sweap-images only) + fail-soft. try/finally → fires on every exit path below.
  try {
    let r;
    try {
      r = sweGradePatch({
        reference: sweReference(task),
        patch: artifact.patch,
        settings: {
          env: process.env, python: PY, proRepo: PRO_REPO, evalDir: EVAL_DIR, dockerhubUser: DOCKERHUB_USER, platform: PLATFORM,
          dockerHost: DOCKER_HOST, memory: getContainerMemoryLimit(task), limitFile: EVAL_DIR + "/memory_limits.json",
          log: (line) => console.log(line),
        },
      });
    } catch (e) {
      if (recordGraded) { try { recordGraded(artifact, { unavailable: true }); } catch {} }
      throw e;
    }
    if (recordGraded) { try { recordGraded(artifact, { ok: r.ok === true, skipped: false }); } catch {} }
    return { ok: r.ok, reason: r.reason, by: p.by, officialAligned: r.officialAligned, officialMetric: r.officialMetric };
  } finally {
    pruneEvalImage(task);
  }
}

function runSweAdapterSecuritySelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass++;
    else { fail++; console.error("[swe-adapter-security-selftest] FAIL " + name); }
  };
  const root = mkdtempSync(path.join(tmpdir(), "omega-swe-path-test-"));
  const repo = path.join(root, "repo");
  const outside = path.join(root, "outside.txt");
  try {
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "safe.js"), "export const safe = true;\n");
    writeFileSync(outside, "host secret\n");
    symlinkSync(outside, path.join(repo, "escape-link"));
    ok("accepts an in-repo file", existingPathInsideRepo(repo, "src/safe.js") === realpathSync(path.join(repo, "src", "safe.js")));
    ok("accepts an in-repo directory", existingPathInsideRepo(repo, "src", { directory: true }) === realpathSync(path.join(repo, "src")));
    ok("rejects lexical traversal", existingPathInsideRepo(repo, "../../outside.txt") === null);
    ok("rejects a symlink escaping the repo", existingPathInsideRepo(repo, "escape-link") === null);
    ok("rejects a file when a directory is required", existingPathInsideRepo(repo, "src/safe.js", { directory: true }) === null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("[swe-adapter-security-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv.includes("--security-selftest") && /swe-adapter\.mjs$/.test(process.argv[1] || "")) {
  process.exitCode = runSweAdapterSecuritySelftest() ? 0 : 1;
}
