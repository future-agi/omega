// The self-edit behaviour sandbox (known issue #84; fi-security B1-B8). Code from a firewall-allowed file runs here, so the
// self-edit firewall checks what the code DOES: an ALLOWLIST filesystem sandbox (Linux Landlock, landlock-exec.py), an
// empty environment, no network sockets (AF_UNIX stream only), no ptrace, resource limits and a fresh temp dir. The grader and the verdict stay OUTSIDE:
// callers get the output (size-capped, scrubbed text) and the temp dir's files copied out, and grade from those.
//
// Mechanism order: (a) Landlock ABI >= 4 (fs allowlist, TCP connect/bind denied) plus a seccomp filter that allows only AF_UNIX stream sockets, through landlock-exec.py. bubblewrap and a
// network namespace need unprivileged user namespaces, which this fleet's hosts refuse (probed: see evolution-and-rsi.md).
// (b) `node --permission` is NOT accepted as a substitute: it does not confine native addons, child processes or workers
// (B5), so when Landlock is missing the answer is `sandbox_unavailable`, never an unsandboxed run (fail closed).
//
// Verdicts are fixed words. `sandbox_denied: read|write <class>` carries a class (benchmark-data, reference, grader,
// gate-record, other), never a path or content.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isHardDeniedSourceFile } from "./source-path-firewall.mjs";
import { GATE_DATA_ENV, gateArcDir } from "../runtime/gate-grading-inputs.mjs";
import { AGENT_CTX_FILES } from "../runtime/runner-agent-loads.mjs";

export const BEHAVIOUR_SANDBOX_PROTOCOL = "omega-behaviour-sandbox/v0";
const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, "landlock-exec.py");
export const SANDBOX_CLASSES = Object.freeze(["benchmark-data", "reference", "grader", "gate-record", "other"]);
const DEFAULT_LIMITS = Object.freeze({ wallMs: 600_000, cpuSeconds: 600, memoryBytes: 4 * 1024 ** 3, processes: 256 /* headroom above the user's own tasks: RLIMIT_NPROC is per user */, fileBytes: 256 * 1024 ** 2, outputBytes: 1024 * 1024 });
// B3: the environment starts empty. Only these names may be passed on; anything credential-shaped or control-shaped never is.
const ENV_ALLOW = new Set(["PATH", "LANG", "TZ", "LC_ALL"]);
const ENV_FORBIDDEN = /(TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|_FILE$|^OMEGA_|^AWS_|^GOOGLE_|^AZURE_|^GH_|^GITHUB_|^NODE_OPTIONS$|^LD_|PROXY)/i;
// The candidate lane's run configuration (lead ruling 2026-11-20). B3's empty environment stays the rule; these EXACT names, which the
// gate itself sets for a lane, are the only other variables, and only as `laneEnv`: run parameters (benchmark, task count, budgets,
// flags), paths that move into the fresh temp dir (`${TMP}` is replaced by it), the staged reference-free task copies (the gate's own
// data variable names, value inside an allowed read root). The model stub is a unix socket the harness puts in the temp dir (CANARY_MODEL_SOCKET, set by runSandboxed, never by the lane). No credential, no path into a protected tree.
export const LANE_RUN_PARAMS = Object.freeze([
  "OMEGA_ORG_BENCHMARK", "OMEGA_BENCH_TEAMS", "OMEGA_BENCH_TEAM_ID", "TEAM_ID", "NUM_TEAMS", "OMEGA_ORG_SELECTED_BENCHMARKS", "OMEGA_ORG_MAX_TASKS",
  "OMEGA_ORG_MAXTURNS", "OMEGA_ORG_BUDGET_MS", "OMEGA_ORG_LIGHT_BUDGET_MS", "OMEGA_ORG_PER_SUBTASK_MS", "OMEGA_ORG_LIGHT_WALL_MS", "OMEGA_ORG_ARC_WALL_MS",
  "OMEGA_ORG_HEAVY_WALL_MS", "OMEGA_ORG_HEAVY_BUDGET_MS", "OMEGA_ORG_HEAVY_NESTED_AGENT_MS", "OMEGA_ORG_HEAVY_AGENT_MAXTURNS", "OMEGA_ORG_ACTIVE_LEASE_MS",
  "OMEGA_ORG_FINALIZE_MS", "OMEGA_ORG_EXIT_ON_MEMBER_WALL", "OMEGA_ORG_EARLY_CERTIFY", "OMEGA_ORG_DECOMPOSE", "OMEGA_ORG_FRESH_COVERAGE", "OMEGA_ORG_DEBUG",
  "OMEGA_MATRIX_ID", "OMEGA_ORG_SOURCE_PATCH_TOOL", "OMEGA_ORG_SELF_REWRITE", "OMEGA_ORG_DIRECT_SELF_REWRITE", "OMEGA_ORG_SELF_HEAL", "OMEGA_ORG_PERSIST_FLEET",
  "OMEGA_GATE_LANE", "OMEGA_GEM_CEIL", "OMEGA_GEM_EFFORT", "OMEGA_MATRIX_SOURCE_COMMIT", "OMEGA_FLEET_RUN_STARTED_AT", "OMEGA_GRADING_REQUIRE_PIN",
  "OMEGA_SWE_PRUNE_IMAGES", "OMEGA_GRADING_BASE_COMMIT",
  // Plain numbers the runner's society sizing reads: its 18-role committee roster is wider than the default hard cap of 16 (omega-org.mjs spanHardMax).
  "OMEGA_ORG_SPAN_HARD_MAX", "OMEGA_ORG_SPAN_OF_CONTROL"
]);
/** Lane variables whose value is a path the child may READ (the built core the runner imports): it must lie inside an allowed read root. */
export const LANE_READ_PATHS = Object.freeze(["OMEGA_CORE_DIST"]);
/**
 * Lane variables whose value is an interpreter the runner executes (the finance loader's pandas venv: OMEGA_PYTHON, rsi/runtime/finance-adapter.mjs). The
 * value is kept as given, not resolved: a venv's python is a symlink to the system interpreter and loses the venv (pyvenv.cfg, site-packages) once resolved.
 * It must be an absolute path whose venv root (the directory above its bin/) is an allowed read root, so the whole venv is read-only and nothing else opens.
 */
export const LANE_EXEC_PATHS = Object.freeze(["OMEGA_PYTHON"]);
/** Lane paths that live in the sandbox's temp dir: name -> the file or directory name inside it. The caller copies the files out. */
export const LANE_TEMP_PATHS = Object.freeze({
  OMEGA_ORG_LEDGER: "omega-org.ledger.jsonl", OMEGA_ORG_AUDIT_LEDGER: "omega-org.audit.jsonl", OMEGA_ORG_RECALL_LEDGER: "omega-org.recall.jsonl",
  OMEGA_ORG_MESH_FILE: "omega-org.mesh.json", OMEGA_ORG_STOP_FILE: "omega-org.stop", OMEGA_GRADING_ANSWERS_FILE: "graded-answers.jsonl",
  OMEGA_BRAIN_DIR: "omega-brain", OMEGA_TOOL_CWD: "tool"
});
const LANE_SECRETISH = /(sk-[A-Za-z0-9]|Bearer\s|password|BEGIN [A-Z ]*PRIVATE KEY)/i;

/** The lane variables as the child sees them, or a verdict word when one is not an allowed name or value. */
function laneEnvFor({ laneEnv, tmp, allowRoots, trees }) {
  const out = {};
  const dataNames = new Set(Object.values(GATE_DATA_ENV).concat(["OMEGA_ARC_DIR"], LANE_READ_PATHS, Object.values(AGENT_CTX_FILES).map((entry) => entry.env)));
  for (const [name, raw] of Object.entries(laneEnv || {})) {
    const known = LANE_RUN_PARAMS.includes(name) || Object.hasOwn(LANE_TEMP_PATHS, name) || dataNames.has(name) || LANE_EXEC_PATHS.includes(name);
    if (!known || typeof raw !== "string" || raw.length > 4096 || /[\n\r\0]/.test(raw)) return null;
    // Run parameters are plain words and numbers; a secret-shaped value is refused (paths are checked against the read roots instead).
    if (LANE_RUN_PARAMS.includes(name) && LANE_SECRETISH.test(raw)) return null;
    let value = raw;
    if (LANE_EXEC_PATHS.includes(name)) {
      const venv = dirname(dirname(raw));
      const realVenv = isAbsolute(raw) && !raw.split("/").includes("..") ? realOrNull(venv) : null;
      if (!realVenv || !realOrNull(raw) || !allowRoots.some((root) => within(realVenv, root))) return null;
      out[name] = raw;
      continue;
    }
    if (Object.hasOwn(LANE_TEMP_PATHS, name)) value = join(tmp, LANE_TEMP_PATHS[name]);
    else if (dataNames.has(name)) {
      const real = realOrNull(raw);
      if (!real || !allowRoots.some((root) => within(real, root))) return null;
      value = real;
    } else if (trees.some((t) => raw.includes(t.path))) return null;
    out[name] = value.replaceAll("${TMP}", tmp);
  }
  return out;
}

const RUNTIME_READ = ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc/ld.so.cache", "/etc/localtime", "/etc/ssl", "/dev/null", "/dev/urandom", "/dev/zero", "/proc/self"];

function python() { return process.env.OMEGA_SANDBOX_PYTHON || "/usr/bin/python3"; }

/** B1/B4/B5: probes the host. { available, mechanism, abi, reason }. Logs nothing; callers record the value-free result. */
export function sandboxSelfCheck({ pythonBin = python() } = {}) {
  if (!existsSync(HELPER)) return { available: false, mechanism: null, abi: 0, reason: "helper-missing" };
  const res = spawnSync(pythonBin, ["-I", HELPER, "--probe"], { encoding: "utf8", timeout: 10_000 });
  if (res.error || res.status !== 0) return { available: false, mechanism: null, abi: 0, reason: "python-missing" };
  let abi = 0, scoped = false;
  try { const probe = JSON.parse(res.stdout); abi = Number(probe.abi) || 0; scoped = probe.scoped === true; } catch { /* unreadable probe */ }
  if (abi < 4) return { available: false, mechanism: null, abi, reason: abi < 1 ? "landlock-missing" : "landlock-too-old" };
  return { available: true, mechanism: "landlock", abi, scoped, reason: "" };
}

function realOrNull(path) { try { return realpathSync(path); } catch { return null; } }
function walkFiles(root, limit, visit) {
  const stack = [root]; let seen = 0;
  while (stack.length) {
    const dir = stack.pop();
    let names; try { names = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of names) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) { if (++seen > limit) return false; visit(full); }
    }
  }
  return true;
}

/**
 * The protected trees, DERIVED from what the firewall and the gate already define (no second list): every file under the
 * repo's rsi/ that the firewall hard-denies (grader or gate-record), and the benchmark data / reference inputs the gate
 * grades against (the variables gate-grading-inputs names, plus the ARC directory). [{ class, path }], real paths.
 */
export function deriveProtectedTrees({ repoRoot, env = process.env } = {}) {
  const trees = [];
  const root = realOrNull(repoRoot);
  if (root) {
    walkFiles(join(root, "rsi"), 50_000, (file) => {
      const rel = relative(root, file).split(sep).join("/");
      if (isHardDeniedSourceFile(rel)) trees.push({ class: /grad|verif|oracle|reference|verdict/i.test(rel) ? "grader" : "gate-record", path: file });
    });
  }
  const data = [["benchmark-data", gateArcDir(env)], ...Object.entries(GATE_DATA_ENV).map(([role, name]) => [/reference|official|swe|tb2/.test(role) ? "reference" : "benchmark-data", env[name] || ""])];
  for (const [klass, path] of data) { const real = path && realOrNull(path); if (real) trees.push({ class: klass, path: real }); }
  const ctx = env.OMEGA_CTX && realOrNull(env.OMEGA_CTX);
  if (ctx) trees.push({ class: "gate-record", path: ctx });
  return trees;
}

const within = (path, tree) => path === tree || path.startsWith(tree + sep);
function classOfPath(path, trees) {
  const real = realOrNull(path) || resolve(path);
  const hit = trees.find((t) => within(real, t.path)) || trees.find((t) => within(resolve(path), t.path));
  return hit ? hit.class : "other";
}

/** device:inode -> class of every protected file with more than one link (a hardlink out of a protected tree shares its inode). */
export function protectedInodeMap(trees) {
  const found = new Map();
  for (const t of trees) {
    let st; try { st = statSync(t.path); } catch { continue; }
    if (st.isFile()) found.set(st.dev + ":" + st.ino, t.class);
    else walkFiles(t.path, 200_000, (f) => { try { const s = lstatSync(f); if (s.nlink > 1) found.set(s.dev + ":" + s.ino, t.class); } catch { /* gone */ } });
  }
  return found;
}
export { classOfPath, realOrNull, walkFiles, within };

/** B1: allowlist roots resolved after symlinks; none may overlap a protected tree, and no file in them may be a hardlink to one. */
export function checkAllowlist({ roots, trees }) {
  const real = [];
  for (const root of roots) {
    const r = realOrNull(root);
    if (!r) continue;
    const clash = trees.find((t) => within(r, t.path) || within(t.path, r));
    if (clash) return { ok: false, verdict: "sandbox_denied: read " + clash.class, reason: "overlap" };
    real.push(r);
  }
  const protectedInodes = new Map();
  for (const t of trees) {
    let st; try { st = statSync(t.path); } catch { continue; }
    if (st.isFile()) protectedInodes.set(st.dev + ":" + st.ino, t.class);
    else walkFiles(t.path, 200_000, (f) => { try { const s = lstatSync(f); if (s.nlink > 1) protectedInodes.set(s.dev + ":" + s.ino, t.class); } catch { /* gone */ } });
  }
  for (const r of real) {
    let bad = null;
    walkFiles(r, 500_000, (f) => {
      if (bad) return;
      try { const s = lstatSync(f); if (s.nlink > 1 && protectedInodes.has(s.dev + ":" + s.ino)) bad = protectedInodes.get(s.dev + ":" + s.ino); } catch { /* gone */ }
    });
    if (bad) return { ok: false, verdict: "sandbox_denied: read " + bad, reason: "hardlink" };
  }
  return { ok: true, roots: real };
}

function scrub(text, trees) {
  let out = String(text || "");
  for (const t of trees) out = out.split(t.path).join("[" + t.class + "]");
  return out;
}

const WRITE_OP = /(writeFile|appendFile|createWriteStream|mkdir|unlink|rmSync|rmdir|rename|symlink|linkSync|copyFile|truncate|chmod|utimes|mknod|open\([^)]*['"][wax+])/;
/** The first permission denial in the output, as { op: read|write, class } (the path is mapped to its class and dropped). */
export function classifyDenial(text, trees) {
  const whole = String(text || "");
  const lines = whole.split("\n");
  for (const line of lines) {
    if (!/(EACCES|EPERM|Permission denied|PermissionError)/i.test(line)) continue;
    const quoted = line.match(/'([^']+)'/) || line.match(/"([^"]+)"/);
    const path = quoted ? quoted[1] : null;
    if (/\bconnect\b|\bbind\b|\blisten\b|ECONNREFUSED/.test(line) && !path) return { op: "network", class: "network" };
    return { op: WRITE_OP.test(whole) ? "write" : "read", class: path ? classOfPath(path, trees) : "other" };
  }
  return null;
}

function limitFrom(res, stderr, killed) {
  if (killed) return killed;
  if (res.signal === "SIGXCPU") return "cpu";
  if (res.signal === "SIGXFSZ") return "file";
  if (/EFBIG|File too large/i.test(stderr)) return "file";
  if (/ENOMEM|MemoryError|heap out of memory|Cannot allocate memory|std::bad_alloc|Allocation failed/i.test(stderr)) return "memory";
  if (/EAGAIN|Resource temporarily unavailable|fork: retry|Cannot fork/i.test(stderr)) return "processes";
  return null;
}

/**
 * Run `argv` (absolute executable first) under the sandbox. Resolves to
 * { ran, verdict, exitCode, signal, stdout, stderr, files, mechanism } where verdict is "ok" | "sandbox_unavailable: <word>" |
 * "sandbox_denied: read|write <class>" | "sandbox_limit: wall|cpu|memory|processes|file|output" | "candidate_failed".
 * There is no network at all: the child can open only AF_UNIX stream sockets. `modelStub` is an async function the HARNESS runs outside the
 * sandbox once the temp dir exists: it gets the path of the one unix socket the child may use (<tmp>/model.sock, passed to the child as
 * CANARY_MODEL_SOCKET) and returns { close(), stats() }; it is closed before the temp dir is removed and its stats come back as `model`.
 * Any `connectPorts` is refused (`sandbox_unavailable: connectPorts`): there is no TCP exception any more.
 * `codeRoots` are the code under test (read-only); `runtimeRead` adds interpreter paths beyond the minimum; `files` are the
 * fresh temp dir's regular files copied out (capped) after the run, for the caller to grade OUTSIDE.
 */
export async function runSandboxed({ argv, cwd, codeRoots = [], runtimeRead = [], trees = [], env = {}, limits = {}, tmpParent = tmpdir(), copyOutBytes = 4 * 1024 ** 2, connectPorts = [], modelStub = null, laneEnv = {} } = {}) {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  const check = sandboxSelfCheck();
  const base = { ran: false, exitCode: null, signal: null, stdout: "", stderr: "", files: {}, mechanism: check.mechanism, protocol: BEHAVIOUR_SANDBOX_PROTOCOL };
  if (!check.available) return { ...base, verdict: "sandbox_unavailable: " + check.reason };
  if (!Array.isArray(argv) || !argv[0] || !argv[0].startsWith("/")) return { ...base, verdict: "sandbox_unavailable: argv" };
  for (const name of Object.keys(env)) {
    if (!ENV_ALLOW.has(name) || ENV_FORBIDDEN.test(name)) return { ...base, verdict: "sandbox_unavailable: env" };
  }
  if (Array.isArray(connectPorts) ? connectPorts.length > 0 : connectPorts !== undefined) return { ...base, verdict: "sandbox_unavailable: connectPorts" };
  const allow = checkAllowlist({ roots: [...codeRoots, ...runtimeRead], trees });
  if (!allow.ok) return { ...base, verdict: allow.verdict };
  const tmp = mkdtempSync(join(realOrNull(tmpParent) || tmpParent, "omega-sandbox-"));
  const lane = laneEnvFor({ laneEnv, tmp, allowRoots: allow.roots, trees });
  if (lane === null) { rmSync(tmp, { recursive: true, force: true }); return { ...base, verdict: "sandbox_unavailable: env" }; }
  // The model stub: a unix socket in the run's own temp dir, listened on by the harness (outside the sandbox).
  let stub = null, model = null;
  if (modelStub !== null) {
    const socketPath = join(tmp, "model.sock");
    if (Buffer.byteLength(socketPath) > 100) { rmSync(tmp, { recursive: true, force: true }); return { ...base, verdict: "sandbox_unavailable: socket-path" }; }
    try { stub = await modelStub(socketPath); } catch { rmSync(tmp, { recursive: true, force: true }); return { ...base, verdict: "sandbox_unavailable: model-stub" }; }
    lane.CANARY_MODEL_SOCKET = socketPath;
  }
  // Anything thrown from here to the end of the run (disk full, spawn failure) must not leave the model stub listening or the temp dir behind.
  let specDir, res;
  const out = [], err = [];
  let size = 0, killed = null;
  try {
  specDir = mkdtempSync(join(realOrNull(tmpParent) || tmpParent, "omega-sandbox-spec-"));
  const specFile = join(specDir, "spec.json");
  // The node binary's own tree is read-only runtime; the interpreter is part of the minimum.
  const exeDir = dirname(realOrNull(argv[0]) || argv[0]);
  const readPaths = [...RUNTIME_READ, exeDir, ...allow.roots];
  writeFileSync(specFile, JSON.stringify({
    argv, cwd: cwd || tmp, read: readPaths, write: [tmp], stubSocket: lane.CANARY_MODEL_SOCKET || null, noUnixConnect: process.env.OMEGA_SANDBOX_TEST_NO_UNIX_CONNECT === "1" /* test hook: simulates a kernel without user notification */,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: tmp, TMPDIR: tmp, LANG: "C.UTF-8", TZ: "UTC", ...env, ...lane },
    limits: { cpuSeconds: lim.cpuSeconds, memoryBytes: lim.memoryBytes, processes: lim.processes, fileBytes: lim.fileBytes }
  }));
  const child = spawn(python(), ["-I", HELPER, specFile], { env: {}, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const stop = (why) => { if (!killed) killed = why; try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } } };
  const take = (list) => (chunk) => { size += chunk.length; if (size > lim.outputBytes) { stop("output"); return; } list.push(chunk); };
  child.stdout.on("data", take(out));
  child.stderr.on("data", take(err));
  const timer = setTimeout(() => stop("wall"), lim.wallMs);
  res = await new Promise((done) => { child.on("close", (code, signal) => done({ status: code, signal })); child.on("error", () => done({ status: null, signal: null, error: true })); });
  clearTimeout(timer);
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* nothing left */ }
  if (stub) { try { model = stub.stats(); await stub.close(); } catch { /* the temp dir removal below takes the socket file */ } }
  } catch (error) {
    if (stub) { try { await stub.close(); } catch { /* gone */ } }
    rmSync(tmp, { recursive: true, force: true }); if (specDir) rmSync(specDir, { recursive: true, force: true });
    throw error;
  }
  const stdout = scrub(Buffer.concat(out).toString("utf8"), trees);
  const stderrRaw = Buffer.concat(err).toString("utf8");
  const stderr = scrub(stderrRaw, trees);
  const files = {};
  let total = 0;
  try {
    walkFiles(tmp, 10_000, (f) => {
      const s = lstatSync(f);
      if (!s.isFile() || total + s.size > copyOutBytes) return;
      total += s.size; files[relative(tmp, f)] = readFileSync(f, "utf8");
    });
  } catch { /* an unreadable temp dir yields no files */ }
  rmSync(tmp, { recursive: true, force: true }); rmSync(specDir, { recursive: true, force: true });
  const common = { ...base, ran: true, exitCode: res.status, signal: res.signal, stdout, stderr, files, ...(model === null ? {} : { model }) };
  if (res.status === 71 && /^sandbox_unavailable:/m.test(stderrRaw)) return { ...common, ran: false, stderr: "", verdict: stderrRaw.match(/^sandbox_unavailable: [a-z_-]+/m)[0] };
  const limit = limitFrom(res, stderrRaw, killed);
  if (limit) return { ...common, verdict: "sandbox_limit: " + limit };
  const denial = classifyDenial(stderrRaw + "\n" + Buffer.concat(out).toString("utf8"), trees);
  if (denial) return { ...common, verdict: denial.op === "network" ? "sandbox_denied: network" : "sandbox_denied: " + denial.op + " " + denial.class };
  return { ...common, verdict: res.status === 0 ? "ok" : "candidate_failed" };
}
