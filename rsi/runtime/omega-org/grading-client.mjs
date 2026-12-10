// grading-client - the runner's side of the grading service (C3b step 2a).
//
// The runner (omega-org.mjs) imports this module FIRST, before any other module, so the built-ins it relies on
// (JSON, child_process, process.execPath) are captured before an editable module could change them.
//
// What it does:
//   1. resolveGradingBase: which commit's grading code grades this run.
//        - OMEGA_GRADING_BASE_COMMIT (with OMEGA_GRADING_GIT_DIR, else the RSI bare store, else the source repo): the
//          promote gate's canaries pin the champion commit this way, for the candidate lane and the champion lane;
//        - OMEGA_GRADING_REQUIRE_PIN=1 without a pinned commit: nothing grades (every verdict is a skip);
//        - otherwise the source tree's HEAD commit (committed code only; an uncommitted edit never grades).
//   2. materializeGradingCheckout: the service files at <commit>, written from their git objects (git ls-tree, git
//      cat-file) into a fresh temp directory, files 0444 and directories 0555, with the git blob id of each file (the
//      manifest). Never the candidate tree.
//   3. starts `node --frozen-intrinsics <checkout>/rsi/runtime/grading-service.mjs --base <commit> --manifest <json>`
//      with an empty environment (no NODE_OPTIONS, so nothing can be preloaded into it) and checks its hello: frozen
//      intrinsics on, and every module it loaded is a manifest file with the pinned blob id.
//   4. register(reference) -> handle: the task's reference data goes to the service at load time and stays there; the
//      handle (ref:<benchmark>:<id>:<sha256-16 of the reference>) is all the runner keeps.
//   5. grade(kind, payload) -> the service's result. When the service is unavailable it throws an error whose
//      gradingUnavailable is true; the oracle router turns that into a skip ("NOT a fail"), never a pass or a fail.
//   6. (C3b 2a follow-up) the answer record: with OMEGA_GRADING_ANSWERS_FILE set (the promote gate sets it for every
//      canary lane), each grade request appends one line: the task (benchmark, id, the runner's reference handle), the
//      kind, the ANSWER part of the request (gradingAnswer: ARC executed outputs, GAIA shaped answers, finance candidate
//      answers), its digest, and what this runner's service replied. The gate grades those answers again with its own
//      service (rsi/runtime/gate-grading.mjs) and counts only its own verdicts; the reply recorded here is a cross-check.
//   7. (C3b 2b2) SWE-bench and Terminal-Bench: their grade needs docker, which the service never touches, so their
//      references stay with this client instead (register(reference, location) returns the handle without starting the
//      service). harnessTaskView(task) gives the oracle router a copy of the task with its reference fields restored,
//      for the adapters' oracles only; recordHarness(kind, payload, reply) records each artifact the oracle graded (the
//      patch, the recreate script, or the snapshot image of a work container) in the answers file, like 6. The promote
//      gate grades those artifacts again in its own pinned harness grader (rsi/runtime/gate-harness-grading.mjs).
// runGradingServiceSync is the same service run once, synchronously, for the promote gate: hello, register, grade, exit.
// It decides no verdict itself and imports only Node built-ins.

import { execFileSync as nodeExecFileSync, spawn as nodeSpawn, spawnSync as nodeSpawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const JSON_STRINGIFY = JSON.stringify;
const JSON_PARSE = JSON.parse;
const NODE_EXEC_PATH = process.execPath;

export const GRADING_CLIENT_PROTOCOL = "omega-grading-client/v1";
export const GRADING_SERVICE_ENTRY = "rsi/runtime/grading-service.mjs";
// The service's whole import closure. Each is hard-denied by the source-path firewall.
export const GRADING_SERVICE_FILES = Object.freeze([
  GRADING_SERVICE_ENTRY,
  "rsi/runtime/omega-org/oracle-verdicts.mjs",
  "rsi/runtime/omega-org/benchmark-graders.mjs",
  "rsi/runtime/omega-org/finance-verdict.mjs",
  "rsi/runtime/omega-org/finance-figures.mjs",
  "rsi/components/verify-by-execution.mjs",
]);
// The strictest freeze Node 22 offers: every intrinsic (Object, Array, String, JSON, ... and their prototypes) frozen.
// Node marks the flag experimental and warns once; only that warning class is silenced.
export const GRADING_NODE_FLAGS = Object.freeze(["--frozen-intrinsics", "--disable-warning=ExperimentalWarning"]);
const COMMIT_RE = /^[0-9a-f]{7,64}$/i;

export const GRADED_ANSWER_PROTOCOL = "omega-graded-answer/v1";
// The benchmarks whose references the client holds itself (their grade runs docker; C3b 2b2).
export const HARNESS_BENCHMARKS = Object.freeze(["swe", "tb2"]);
const isHarnessBenchmark = (benchmark) => benchmark === "swe" || benchmark === "tb2";
const HANDLE_RE = /^ref:([a-z0-9]+):(.+):([0-9a-f]{16})$/;

/** The handle of a reference: ref:<benchmark>:<id>:<sha256-16 of its JSON>. The runner and the gate compute it alike. */
export function referenceHandle(reference) {
  const text = JSON_STRINGIFY(reference);
  return "ref:" + String(reference && reference.benchmark || "?") + ":" + String(reference && reference.id || "?") + ":" + createHash("sha256").update(text).digest("hex").slice(0, 16);
}
/** { benchmark, id, digest } of a handle, or null. */
export function parseReferenceHandle(handle) {
  const match = HANDLE_RE.exec(String(handle || ""));
  return match ? { benchmark: match[1], id: match[2], digest: match[3] } : null;
}
/**
 * The answer part of a grade request: what the candidate submitted, nothing the runner chose about how to grade it (no
 * handle, task fields, options or oracle id). null for a kind that carries no answer.
 */
export function gradingAnswer(kind, payload = {}) {
  const p = payload && typeof payload === "object" ? payload : {};
  if (kind === "arc-train") return { trainOut: p.trainOut === undefined ? null : p.trainOut };
  if (kind === "arc-test") return { got: p.got === undefined ? null : p.got };
  if (kind === "gaia") return { answers: Array.isArray(p.answers) ? p.answers.map((a) => String(a && a.answer)) : [] };
  if (kind === "finance") {
    return { candidates: Array.isArray(p.candidates) ? p.candidates.map((c) => (c && typeof c === "object" ? { answer: c.answer == null ? null : c.answer, by: c.by == null ? null : c.by } : null)) : [] };
  }
  if (kind === "swe" || kind === "tb2") return { artifact: harnessArtifact(p.artifact) };
  return null;
}
/** The gradable part of a harness artifact: a patch, a recreate script, or a snapshot image id (null otherwise). */
export function harnessArtifact(artifact) {
  const a = artifact && typeof artifact === "object" ? artifact : {};
  if (a.kind === "patch" && typeof a.patch === "string") return { kind: "patch", patch: a.patch };
  if (a.kind === "script" && typeof a.script === "string") return { kind: "script", script: a.script };
  if (a.kind === "image" && typeof a.image === "string" && /^sha256:[0-9a-f]{64}$/.test(a.image)) return { kind: "image", image: a.image };
  return null;
}
/** sha256-16 of { kind, answer } as JSON. */
export function gradingAnswerDigest(kind, answer) {
  return createHash("sha256").update(JSON_STRINGIFY({ kind, answer })).digest("hex").slice(0, 16);
}
/** What a service reply said, per kind (the fields a verdict turns on). */
export function gradingReplySummary(kind, result) {
  if (!result || typeof result !== "object") return { error: "no result" };
  if (result.referenceMissing) return { referenceMissing: true };
  if (kind === "arc-train") return { trainPass: result.trainPass === true };
  if (kind === "arc-test") return { pass: result.pass === true };
  if (kind === "gaia") return result.noGold ? { noGold: true } : { pass: result.pass === true, ...(result.pass ? { index: result.index } : {}) };
  if (kind === "finance") return { ok: result.ok === true, skipped: result.skipped === true, officialMetric: result.officialMetric || null };
  if (kind === "swe" || kind === "tb2") return { ok: result.ok === true, skipped: result.skipped === true };
  return { error: "unknown kind" };
}

export function gradingUnavailable(message) {
  const error = new Error("grading service unavailable: " + message);
  error.gradingUnavailable = true;
  return error;
}
export function isGradingUnavailable(error) {
  return !!(error && error.gradingUnavailable === true);
}

function git(args, opts = {}) {
  return String(nodeExecFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000, ...opts })).trim();
}
function commitIn(gitDir, commitish) {
  try { return git(["--git-dir", gitDir, "rev-parse", "--verify", "--quiet", commitish + "^{commit}"]); } catch { return ""; }
}

/** Which commit's grading code grades this run. Returns { ok, commit, gitDir, source } or { ok:false, reason }. */
export function resolveGradingBase({ env = process.env, sourceRoot = "", ctx = "" } = {}) {
  const pinned = String(env.OMEGA_GRADING_BASE_COMMIT || "").trim();
  if (pinned) {
    if (!COMMIT_RE.test(pinned)) return { ok: false, reason: "OMEGA_GRADING_BASE_COMMIT is not a commit id" };
    const dirs = [];
    if (env.OMEGA_GRADING_GIT_DIR) dirs.push(String(env.OMEGA_GRADING_GIT_DIR));
    if (ctx && existsSync(resolve(ctx, "rsi-git/bare/omega.git"))) dirs.push(resolve(ctx, "rsi-git/bare/omega.git"));
    if (sourceRoot) { try { dirs.push(git(["-C", sourceRoot, "rev-parse", "--absolute-git-dir"])); } catch {} }
    for (const gitDir of dirs) {
      const commit = commitIn(gitDir, pinned);
      if (commit) return { ok: true, commit, gitDir, source: "pinned" };
    }
    return { ok: false, reason: "pinned grading base " + pinned + " is not in " + (dirs.join(", ") || "any git store") };
  }
  if (String(env.OMEGA_GRADING_REQUIRE_PIN || "") === "1") {
    return { ok: false, reason: "this run must pin its grading base (OMEGA_GRADING_BASE_COMMIT) and did not" };
  }
  try {
    const gitDir = git(["-C", sourceRoot, "rev-parse", "--absolute-git-dir"]);
    const commit = commitIn(gitDir, "HEAD");
    if (commit) return { ok: true, commit, gitDir, source: "source-head" };
  } catch {}
  return { ok: false, reason: "the source tree " + (sourceRoot || "(none)") + " has no git commit to grade from" };
}

function gitBlobId(buffer, idLength) {
  return createHash(idLength === 64 ? "sha256" : "sha1").update("blob " + buffer.length + "\0").update(buffer).digest("hex");
}
function setTreeMode(dir, fileMode, dirMode) {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) setTreeMode(abs, fileMode, dirMode);
    else chmodSync(abs, fileMode);
  }
  chmodSync(dir, dirMode);
}
export function removeGradingCheckout(dir) {
  try { if (dir && existsSync(dir)) { setTreeMode(dir, 0o644, 0o755); rmSync(dir, { recursive: true, force: true }); } } catch {}
}

/** A read-only archive of the service files at `commit`. Returns { ok, dir, manifest } or { ok:false, reason }. */
export function materializeGradingCheckout({ commit, gitDir, root = tmpdir(), files = GRADING_SERVICE_FILES, what = "the grading service" } = {}) {
  let dir = "";
  try {
    const manifest = {};
    const listing = git(["--git-dir", gitDir, "ls-tree", "-z", commit, "--", ...files], { maxBuffer: 1 << 20 });
    for (const entry of listing.split("\0").filter(Boolean)) {
      const match = /^\d+ blob ([0-9a-f]{40,64})\t(.+)$/.exec(entry);
      if (match) manifest[match[2]] = match[1];
    }
    const missing = files.filter((f) => !manifest[f]);
    if (missing.length) return { ok: false, reason: "base " + commit.slice(0, 12) + " has no " + missing.join(", ") + " (it predates " + what + ")" };
    dir = mkdtempSync(join(root, "omega-grading-" + commit.slice(0, 12) + "-"));
    // Each file is written from its git object at the base commit (git cat-file), so the checkout holds exactly the
    // committed bytes of the service files and nothing else.
    for (const file of files) {
      const content = nodeExecFileSync("git", ["--git-dir", gitDir, "cat-file", "blob", manifest[file]], { maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"], timeout: 30000 });
      if (gitBlobId(content, manifest[file].length) !== manifest[file]) throw new Error(file + " is not blob " + manifest[file]);
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), content);
    }
    setTreeMode(dir, 0o444, 0o555);
    return { ok: true, dir, manifest };
  } catch (e) {
    removeGradingCheckout(dir);
    return { ok: false, reason: "could not check out the grading service at " + String(commit).slice(0, 12) + ": " + String(e && e.message || e).slice(0, 300) };
  }
}

/** Why a service's hello is not the pinned service: wrong base, unfrozen intrinsics, a module off the manifest. */
export function gradingHelloProblems(info, { commit, manifest }) {
  const problems = [];
  if (!info || info.base !== commit) problems.push("base " + (info && info.base) + " is not " + commit);
  if (!info || info.frozenIntrinsicsFlag !== true || info.intrinsicsFrozen !== true) problems.push("intrinsics are not frozen");
  const modules = (info && Array.isArray(info.modules)) ? info.modules : [];
  for (const m of modules) if (!m || !manifest || manifest[m.path] !== m.blob) problems.push("unexpected module " + (m && m.path));
  if (!modules.some((m) => m && m.path === GRADING_SERVICE_ENTRY)) problems.push("the entry is not in the module list");
  return problems;
}

function serviceArgs(dir, commit, manifest) {
  return [...GRADING_NODE_FLAGS, join(dir, GRADING_SERVICE_ENTRY), "--base", commit, "--manifest", JSON_STRINGIFY(manifest)];
}

/**
 * The grading service run once, synchronously (the promote gate's way to it): starts the service files of `commit`
 * (looked up in `gitDir`) the same way the runner's client does, sends hello, every reference, every request, closes
 * stdin, and reads the replies. requests: [{ id, kind, handle, ...payload }]. Returns
 * { ok, reason, commit, hello, results: Map(id -> { ok, result | error }) }; ok is false when the base cannot be resolved
 * or checked out, the service does not answer, or its hello is not the pinned service.
 */
export function runGradingServiceSync({ commit, gitDir, references = [], requests = [], checkoutRoot = tmpdir(), timeoutMs = 120000 } = {}) {
  const results = new Map();
  if (!COMMIT_RE.test(String(commit || "")) || !gitDir) return { ok: false, reason: "no pinned grading base", commit: commit || null, hello: null, results };
  const full = commitIn(gitDir, String(commit));
  if (!full) return { ok: false, reason: "grading base " + commit + " is not in " + gitDir, commit, hello: null, results };
  const checkout = materializeGradingCheckout({ commit: full, gitDir, root: checkoutRoot });
  if (!checkout.ok) return { ok: false, reason: checkout.reason, commit: full, hello: null, results };
  try {
    const lines = [JSON_STRINGIFY({ op: "hello", id: "hello" })];
    for (const r of references) lines.push(JSON_STRINGIFY({ op: "register", handle: r.handle, reference: r.reference }));
    for (const q of requests) lines.push(JSON_STRINGIFY({ ...q, op: "grade" }));
    const res = nodeSpawnSync(NODE_EXEC_PATH, serviceArgs(checkout.dir, full, checkout.manifest), {
      cwd: checkout.dir, env: {}, input: lines.join("\n") + "\n", encoding: "utf8", timeout: Math.max(1000, Number(timeoutMs) || 120000), maxBuffer: 64 << 20,
    });
    for (const line of String(res.stdout || "").split("\n")) {
      if (!line) continue;
      let message;
      try { message = JSON_PARSE(line); } catch { continue; }
      if (message && message.id != null) results.set(message.id, message);
    }
    const helloReply = results.get("hello");
    results.delete("hello");
    const hello = helloReply && helloReply.ok ? helloReply.result : null;
    const problems = gradingHelloProblems(hello, { commit: full, manifest: checkout.manifest });
    if (res.error || res.status !== 0 || problems.length) {
      const why = res.error ? String(res.error.message || res.error) : res.status !== 0 ? "service exited " + (res.signal || res.status) + " " + String(res.stderr || "").trim().slice(-300) : problems.join("; ");
      return { ok: false, reason: "grading service at " + full.slice(0, 12) + ": " + why, commit: full, hello, results };
    }
    return { ok: true, reason: "", commit: full, hello, results };
  } finally {
    removeGradingCheckout(checkout.dir);
  }
}

/**
 * The runner's grading client. Nothing starts until the first register() or grade(). Options: env, sourceRoot, ctx,
 * log, timeoutMs (per request, default OMEGA_GRADING_TIMEOUT_MS or 120000), answersFile (default
 * OMEGA_GRADING_ANSWERS_FILE; when set, every grade request is recorded there, see 6. above), candidate (the gate's candidate mode: the client
 * never starts a service, reads no git store and holds no reference; register() keeps only the id, and every grade is recorded as unavailable, so
 * the oracle router reports a skip and the gate grades the recorded answers outside the sandbox).
 */
export function createGradingClient({ env = process.env, sourceRoot = "", ctx = "", log = () => {}, timeoutMs = null, answersFile = null, candidate = false } = {}) {
  const requestMs = Math.max(1000, Number(timeoutMs || env.OMEGA_GRADING_TIMEOUT_MS || 120000));
  const recordFile = String(answersFile || env.OMEGA_GRADING_ANSWERS_FILE || "");
  let recordSeq = 0;
  // One line per grade request: the answer the runner submitted and what its service replied (see 6. above).
  function recordAnswer(kind, payload, reply) {
    if (!recordFile) return;
    const task = parseReferenceHandle(payload && payload.handle);
    const answer = gradingAnswer(kind, payload);
    try {
      appendFileSync(recordFile, JSON_STRINGIFY({
        protocol: GRADED_ANSWER_PROTOCOL, seq: ++recordSeq, ts: new Date().toISOString(),
        benchmark: task ? task.benchmark : null, task: task ? task.id : null,
        // A candidate-mode handle is minted from a reference-free task, so it is not the gate's: the record names the task and no handle (gate-grading.mjs recordTask).
        handle: candidate ? null : (payload && payload.handle) || null,
        kind, answer, answerDigest: gradingAnswerDigest(kind, answer), runner: reply,
      }) + "\n");
    } catch {}
  }
  const CANDIDATE_REASON = "candidate mode: the gate grades the recorded answers outside the sandbox";
  const state = { phase: candidate ? "unavailable" : "idle", reason: candidate ? CANDIDATE_REASON : "", base: null, checkout: null, child: null, hello: null, helloPromise: null };
  const pending = new Map();
  const registered = new Set();
  // SWE and TB2 references (7. above): handle -> { reference, location }, copies the caller cannot reach.
  const harness = new Map();
  let nextId = 1;
  let buffer = "";

  function setRef(active) {
    const c = state.child;
    if (!c) return;
    try { if (active) { c.ref(); c.stdout.ref(); } else { c.unref(); c.stdout.unref(); c.stdin.unref && c.stdin.unref(); c.stderr.unref(); } } catch {}
  }
  function markUnavailable(reason) {
    if (state.phase !== "unavailable") log("[grading] UNAVAILABLE (every verdict is a skip until the runner restarts): " + reason);
    state.phase = "unavailable";
    state.reason = reason;
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(gradingUnavailable(reason)); }
    pending.clear();
    if (state.child) { try { state.child.kill("SIGKILL"); } catch {} }
  }
  function onLine(line) {
    let message;
    try { message = JSON_PARSE(line); } catch { return; }
    const p = message && pending.get(message.id);
    if (!p) return;
    pending.delete(message.id);
    clearTimeout(p.timer);
    if (!pending.size) setRef(false);
    if (message.ok) p.resolve(message.result);
    else p.reject(new Error("grading service: " + String(message.error || "error")));
  }
  function send(message) {
    state.child.stdin.write(JSON_STRINGIFY(message) + "\n");
  }
  function request(op, payload = {}) {
    return new Promise((resolveRequest, rejectRequest) => {
      if (state.phase === "unavailable" || !state.child) return rejectRequest(gradingUnavailable(state.reason || "not started"));
      const id = nextId++;
      const timer = setTimeout(() => {
        if (pending.delete(id)) markUnavailable("no reply to " + op + " within " + requestMs + " ms");
      }, requestMs);
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      setRef(true);
      try { send({ ...payload, op, id }); } catch (e) { markUnavailable("write failed: " + String(e && e.message)); }
    });
  }
  const checkHello = (info) => gradingHelloProblems(info, { commit: state.base.commit, manifest: state.checkout.manifest });
  function start() {
    if (state.phase !== "idle") return state.phase === "ready" || state.phase === "starting";
    state.phase = "starting";
    const base = resolveGradingBase({ env, sourceRoot, ctx });
    if (!base.ok) { markUnavailable(base.reason); return false; }
    state.base = base;
    const checkout = materializeGradingCheckout({ commit: base.commit, gitDir: base.gitDir, root: env.OMEGA_GRADING_CHECKOUT_ROOT || tmpdir() });
    if (!checkout.ok) { markUnavailable(checkout.reason); return false; }
    state.checkout = checkout;
    process.once("exit", () => { try { state.child && state.child.kill("SIGKILL"); } catch {} removeGradingCheckout(checkout.dir); });
    let child;
    try {
      child = nodeSpawn(NODE_EXEC_PATH, serviceArgs(checkout.dir, base.commit, checkout.manifest), {
        cwd: checkout.dir,
        env: {},
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) { markUnavailable("spawn failed: " + String(e && e.message)); return false; }
    state.child = child;
    let stderrTail = "";
    child.stderr.on("data", (d) => { stderrTail = (stderrTail + String(d)).slice(-2000); });
    child.stdout.on("data", (d) => {
      buffer += String(d);
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); if (line) onLine(line); }
    });
    child.stdin.on("error", () => {});
    child.on("error", (e) => markUnavailable("service error: " + String(e && e.message)));
    child.on("exit", (code, signal) => { if (state.phase !== "unavailable") markUnavailable("service exited (" + (signal || code) + ") " + stderrTail.trim().slice(-400)); });
    state.helloPromise = request("hello").then((info) => {
      const problems = checkHello(info);
      if (problems.length) { markUnavailable("service check failed: " + problems.join("; ")); throw gradingUnavailable(state.reason); }
      state.hello = info;
      state.phase = "ready";
      log("[grading] service ready: base " + base.commit.slice(0, 12) + " (" + base.source + "), node " + info.node + " " + info.execArgv.join(" ") + ", modules " + info.modules.map((m) => m.path.replace(/^rsi\//, "")).join(", "));
      return info;
    });
    // The child keeps the runner alive only while a request is pending (request() refs it, the last reply unrefs it).
    state.helloPromise.catch(() => {});
    return true;
  }

  return {
    /**
     * Send a task's reference data to the service; returns its handle, or null when grading is unavailable. A SWE or
     * TB2 reference (and its location, TB2's tests directory) stays in this client (7. above).
     */
    register(reference, location = null) {
      const text = JSON_STRINGIFY(reference);
      const handle = referenceHandle(reference);
      // Candidate mode holds nothing: no service, no harness reference. The handle only names the task for the answer record (the task keeps it).
      if (candidate) return reference && isHarnessBenchmark(reference.benchmark) ? null : handle;
      if (reference && isHarnessBenchmark(reference.benchmark)) {
        if (!harness.has(handle)) harness.set(handle, { reference: JSON_PARSE(text), location: location ? JSON_PARSE(JSON_STRINGIFY(location)) : null });
        return handle;
      }
      if (registered.has(handle)) return handle;
      if (!start() || state.phase === "unavailable") return null;
      try { state.child.stdin.write("{\"op\":\"register\",\"handle\":" + JSON_STRINGIFY(handle) + ",\"reference\":" + text + "}\n"); } catch (e) { markUnavailable("write failed: " + String(e && e.message)); return null; }
      registered.add(handle);
      return handle;
    },
    /**
     * The task the swe and tb2 oracles grade: a copy of `task` with its reference fields restored from the holder, or
     * null when the holder has no reference for its handle (the router then reports a skip).
     */
    harnessTaskView(task) {
      const entry = task && typeof task === "object" ? harness.get(task.referenceHandle) : null;
      if (!entry) return null;
      const ref = JSON_PARSE(JSON_STRINGIFY(entry.reference));
      if (ref.benchmark === "swe") {
        return { ...task, id: ref.id, benchmark: "swe", repo: ref.repo, base: ref.base, _image: ref.image, _setup: ref.setup, _tests: ref.tests, _f2p: ref.f2p, _p2p: ref.p2p };
      }
      return {
        ...task, id: ref.id, benchmark: "tb2", _image: ref.image, workdir: ref.workdir, _verifierTimeoutSec: ref.verifierTimeoutSec, _memoryMb: ref.memoryMb,
        _cpus: ref.cpus, _allowInternet: ref.allowInternet, _testFiles: ref.tests, _tests: entry.location ? entry.location.testsDir : null,
      };
    },
    /** Is every grade recorded for the promote gate (OMEGA_GRADING_ANSWERS_FILE)? The tb2 oracle then snapshots work containers. */
    recordsAnswers() {
      return !!recordFile;
    },
    /** Record one artifact a swe or tb2 oracle graded, with what the oracle said (7. above). */
    recordHarness(kind, payload = {}, reply = null) {
      if (kind !== "swe" && kind !== "tb2") return;
      if (!harnessArtifact(payload && payload.artifact)) return;
      recordAnswer(kind, payload, reply && typeof reply === "object" && reply.unavailable ? { unavailable: true } : gradingReplySummary(kind, reply));
    },
    /** One grade decision by the service (kind: arc-train, arc-test, gaia, finance); recorded when answersFile is set. */
    async grade(kind, payload = {}) {
      let result;
      try {
        if (!start()) throw gradingUnavailable(state.reason);
        await state.helloPromise;
        result = await request("grade", { ...payload, kind });
      } catch (e) {
        recordAnswer(kind, payload, isGradingUnavailable(e) ? { unavailable: true } : { error: String(e && e.message || e).slice(0, 200) });
        throw e;
      }
      recordAnswer(kind, payload, gradingReplySummary(kind, result));
      return result;
    },
    /** The service's own description (base, node flags, frozen intrinsics, loaded modules with blob ids). */
    async hello() {
      if (!start()) throw gradingUnavailable(state.reason);
      return await state.helloPromise;
    },
    status() {
      return { protocol: GRADING_CLIENT_PROTOCOL, phase: state.phase, reason: state.reason, base: state.base, checkoutDir: state.checkout && state.checkout.dir, pid: state.child && state.child.pid };
    },
    close() {
      try { if (state.child) state.child.stdin.end(); } catch {}
    },
  };
}
