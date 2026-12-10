#!/usr/bin/env node
/**
 * surface-pilot: run the SAME tasks through more than one Omega surface and grade every surface's
 * final answer with the SAME evaluator, so the cross-surface comparison is honest.
 *
 *   node surface-pilot.mjs <spec.json> [--surfaces tui,managed,browser] [--out <dir>]
 *
 * Surfaces (default: tui,managed — `browser` is a separately risked lane, opt in explicitly):
 *   tui      shells out to batch-drive.mjs UNCHANGED into an isolated run dir, then reads
 *            `row.answer` from that run's own private ledger (batch-drive.mjs:3849).
 *   managed  drives createAgentLoopExecutor IN-PROCESS (executor.ts:443); the answer is
 *            result.finalMessage.text (executor.ts:1940/1945). No daemon, no port.
 *   browser  the SAME loop and the SAME core toolkit PLUS the browser tools, mounted via
 *            `buildTools` (executor.ts:281-286). Reports "unsupported" WITH a reason when it cannot run.
 *
 * COMPARABLE, NOT DURABLE. Nothing here writes into a campaign ledger, produces PTY evidence, or
 * claims durability; batch-drive's durability gate (verifiedRawPtyEvidence, batch-drive.mjs:526)
 * still governs the campaign and these rows must never be merged back into it.
 *
 * THREE HONESTY RULES, enforced structurally:
 *  1. A MISSING ANSWER IS NEVER A WRONG ANSWER — status "no-answer", excluded from every pass rate.
 *  2. A GRADER THAT NEVER RAN IS NEVER A WRONG ANSWER — a fail-closed oracle (evidence.failClosed,
 *     evidence.evaluated === false, or a `*_ran` check that is not true) is status "ungraded" and is
 *     excluded exactly like a missing answer. See classifyOracle.
 *  3. LANES THAT ARE NOT COMPOSED ALIKE ARE NOT COMPARABLE — the per-lane toolkit, turn budget,
 *     isolation and approval posture are recorded in the artifact and any difference is printed as a
 *     loud warning, so an asymmetric run can never be read as a clean surface comparison.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { CORE_MODEL_TOOLS } from "./model-isolation.mjs";
import { tuiSimulationOutputRoot, tuiSimulationRunsDir } from "./runtime-paths.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..", "..");
const MODEL = process.env.OMEGA_LIVE_MODEL?.trim() || "gpt-5.6-terra";

export const SUPPORTED_SURFACES = Object.freeze(["tui", "managed", "browser"]);
export const ARTIFACT_KIND = "omega-surface-pilot-comparison/v2";
/** ONE turn budget for every lane this pilot actually controls (managed + browser). */
export const SURFACE_MAX_TURNS = 12;

// --- pure parts (unit-tested in surface-pilot.test.mjs: no model, no docker, no fs) -------------

/** Parse the argv tail. Throws on anything unrecognised rather than guessing. */
export function parseArgs(argv) {
  let specPath;
  let outDir = null;
  let surfaces = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--surfaces") {
      surfaces = String(argv[++i] ?? "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
      if (surfaces.length === 0) throw new Error("--surfaces requires at least one surface");
      const unknown = surfaces.find((s) => !SUPPORTED_SURFACES.includes(s));
      if (unknown !== undefined) throw new Error(`unknown surface: ${unknown} (supported: ${SUPPORTED_SURFACES.join(",")})`);
    } else if (arg === "--out") {
      outDir = String(argv[++i] ?? "").trim();
      if (outDir.length === 0) throw new Error("--out requires a directory");
    } else if (arg.startsWith("--")) throw new Error(`unknown option: ${arg}`);
    else if (specPath === undefined) specPath = arg;
    else throw new Error(`unexpected positional argument: ${arg}`);
  }
  if (specPath === undefined) throw new Error("usage: node surface-pilot.mjs <spec.json> [--surfaces a,b] [--out dir]");
  return { specPath, surfaces: [...new Set(surfaces ?? ["tui", "managed"])], outDir };
}

/**
 * Every run root a pilot must never touch, as RESOLVED PATHS.
 *
 * The canonical one is tuiSimulationRunsDir() (runtime-paths.mjs:16-18) — `<repo>/.omega/experiments/
 * tui-real-simulation/runs` — which is exactly the tree `select-batch --skip-attempted` scans. The TUI
 * lane mints genuinely durable rows there and durableCampaignResultFingerprint does not test taskOk, so
 * one graded FAIL banked into it is permanent and never retried. Name matching cannot see that path:
 * containment can.
 */
export function protectedRunRoots({ env = process.env, home = homedir() } = {}) {
  const roots = [tuiSimulationRunsDir(env), tuiSimulationOutputRoot(env), resolve(home, "omega-bench-runs")];
  for (const key of ["TUI_SIM_RUN_DIR", "TUI_SIM_OUTPUT_ROOT", "OMEGA_BENCH_RUNS_DIR"]) {
    const configured = String(env[key] ?? "").trim();
    if (configured.length > 0) roots.push(resolve(configured));
  }
  return [...new Set(roots)];
}

/** True when `abs` is `root` or lives underneath it. */
function containedIn(abs, root) {
  return abs === root || abs.startsWith(`${root}${sep}`);
}

/**
 * Refuse to write anywhere that could be a campaign ledger. TUI_SIM_RUN_DIR sets runDir DIRECTLY
 * (batch-drive.mjs:1854) and the campaign shares one ledger across shards exactly that way, so an out
 * dir aimed at a live run tree would append pilot rows into the corpus. Fail loudly instead.
 *
 * Containment is tested BOTH ways: an out dir inside a run root would write into the campaign, and an
 * out dir that CONTAINS a run root puts the pilot's own subtree on top of it. Names are only a
 * last-resort backstop for trees this process cannot resolve.
 */
export function assertSafeOutDir(dir, { home = homedir(), env = process.env, runRoots } = {}) {
  const abs = resolve(dir);
  if (abs === resolve(home)) throw new Error("refusing to use $HOME as the output dir");
  const roots = runRoots === undefined ? protectedRunRoots({ env, home }) : runRoots.map((r) => resolve(r));
  for (const root of roots) {
    if (containedIn(abs, root)) throw new Error(`refusing to write inside a campaign run root: ${abs} is inside ${root}`);
    if (containedIn(root, abs)) throw new Error(`refusing to write above a campaign run root: ${abs} contains ${root}`);
  }
  const parts = abs.split(sep);
  for (const segment of ["omega-bench-runs", "goal10k"]) {
    if (parts.includes(segment)) throw new Error(`refusing to write into a campaign run tree: ${abs}`);
  }
  if (parts.includes(".private")) throw new Error(`refusing to write inside a private ledger dir: ${abs}`);
  return abs;
}

/**
 * Classify a surface's final answer. Anything that is not a non-empty string is a NO-ANSWER — the
 * managed equivalent of the TUI empty-finalization mode (narrationFromContent returns undefined for
 * empty content, executor.ts:2143-2146). It must never reach an evaluator.
 */
export function classifyAnswer(value) {
  if (typeof value !== "string") return { status: "no-answer", answer: null, reason: `answer is ${value === undefined ? "absent" : typeof value}` };
  if (value.trim().length === 0) return { status: "no-answer", answer: null, reason: "answer is empty text" };
  return { status: "answer", answer: value, reason: null };
}

/**
 * Did this oracle actually GRADE the answer? Decided STRUCTURALLY, never by matching error text.
 *
 * bfcl-evaluator.mjs:194 failedEvaluation() returns `{pass:false, evidence:{evaluated:false,
 * failClosed:true}, checks:[{id:"bfcl_ast_checker_ran", pass:false}]}` — an INFRASTRUCTURE failure
 * (shim missing, interpreter absent, content hash drifted) wearing a wrong-answer's clothes. Banking
 * that as a model failure would understate every surface equally and silently.
 *
 * Returns { status: "graded" | "ungraded", pass, reason }.
 */
export function classifyOracle(oracle) {
  if (oracle === undefined || oracle === null) return { status: "ungraded", pass: null, reason: "no oracle was produced" };
  if (oracle.excluded === true) return { status: "ungraded", pass: null, reason: "oracle marked the task excluded (e.g. contested gold)" };
  if (oracle.pass === null) return { status: "ungraded", pass: null, reason: "oracle returned no verdict" };
  if (oracle.evidence?.failClosed === true) return { status: "ungraded", pass: null, reason: "grader failed closed: evidence.failClosed" };
  if (oracle.evidence?.evaluated === false) return { status: "ungraded", pass: null, reason: "grader never evaluated the answer: evidence.evaluated === false" };
  const neverRan = Array.isArray(oracle.checks)
    ? oracle.checks.find((check) => typeof check?.id === "string" && check.id.endsWith("_ran") && check.pass !== true)
    : undefined;
  if (neverRan !== undefined) return { status: "ungraded", pass: null, reason: `grader never ran: check ${neverRan.id} is not passing` };
  if (typeof oracle.pass !== "boolean") return { status: "ungraded", pass: null, reason: `oracle.pass is ${typeof oracle.pass}, not a verdict` };
  return { status: "graded", pass: oracle.pass, reason: null };
}

/** A cell's comparable verdict: true/false only when actually graded, else null (never counted). */
export function cellVerdict(cell) {
  return cell?.status === "graded" && typeof cell?.graded?.pass === "boolean" ? cell.graded.pass : null;
}

/** Roll cells up into per-surface pass rates and per-task cross-surface agreement. */
export function summarizeComparison(cells) {
  const surfaces = {};
  const byTask = new Map();
  for (const cell of cells) {
    const bucket = (surfaces[cell.surface] ??= { total: 0, graded: 0, pass: 0, fail: 0, excluded: 0, ungraded: 0, noAnswer: 0, error: 0, unsupported: 0, passRate: null });
    bucket.total += 1;
    const verdict = cellVerdict(cell);
    if (cell.status === "graded") {
      if (verdict === null) bucket.excluded += 1;
      else { bucket.graded += 1; bucket[verdict ? "pass" : "fail"] += 1; }
    } else if (cell.status === "ungraded") bucket.ungraded += 1; // the grader never ran: NOT a wrong answer
    else if (cell.status === "no-answer") bucket.noAnswer += 1;
    else if (cell.status === "unsupported") bucket.unsupported += 1;
    else bucket.error += 1;

    const entry = byTask.get(cell.taskId) ?? { taskId: cell.taskId, family: cell.family, verdicts: {}, statuses: {}, answers: {} };
    entry.verdicts[cell.surface] = verdict;
    entry.statuses[cell.surface] = cell.status;
    if (typeof cell.answer === "string") entry.answers[cell.surface] = cell.answer;
    byTask.set(cell.taskId, entry);
  }
  for (const bucket of Object.values(surfaces)) bucket.passRate = bucket.graded > 0 ? bucket.pass / bucket.graded : null;

  const tasks = [];
  const agreement = { agree: 0, disagree: 0, insufficient: 0 };
  for (const entry of byTask.values()) {
    const comparable = Object.values(entry.verdicts).filter((v) => typeof v === "boolean");
    const verdict = comparable.length < 2 ? "insufficient" : comparable.every((v) => v === comparable[0]) ? "agree" : "disagree";
    agreement[verdict] += 1;
    const texts = Object.values(entry.answers).map((a) => a.trim());
    tasks.push({
      taskId: entry.taskId, family: entry.family, verdicts: entry.verdicts, statuses: entry.statuses,
      agreement: verdict, answersIdentical: texts.length < 2 ? null : texts.every((t) => t === texts[0]),
    });
  }
  return { surfaces, tasks, agreement };
}

// --- comparability disclosure (D3): what each lane was actually composed of ----------------------

const sortedNames = (names) => (Array.isArray(names) ? [...names].map(String).sort() : null);

/**
 * Compare the recorded lane compositions. Any difference in toolkit, turn budget, isolation or
 * approval posture means the run measured COMPOSITION, not surface — say so, loudly.
 *
 * `lanes` is `{ [surface]: { toolNames, maxTurns, isolation, approvalPolicy } }`.
 */
export function summarizeLaneComparability(lanes) {
  const names = Object.keys(lanes ?? {}).sort();
  if (names.length < 2) return { comparable: null, warnings: [], lanes: lanes ?? {} };
  const warnings = [];
  const values = (pick) => names.map((surface) => [surface, pick(lanes[surface] ?? {})]);
  const allEqual = (pairs, format) => new Set(pairs.map(([, v]) => format(v))).size === 1;

  const toolPairs = values((lane) => sortedNames(lane.toolNames));
  if (!allEqual(toolPairs, (v) => JSON.stringify(v))) {
    const union = [...new Set(toolPairs.flatMap(([, v]) => v ?? []))].sort();
    const detail = toolPairs.map(([surface, v]) => {
      if (v === null) return `${surface}=UNKNOWN`;
      const missing = union.filter((n) => !v.includes(n));
      return `${surface}=${v.length}${missing.length > 0 ? ` (missing ${missing.join(",")})` : ""}`;
    }).join(" | ");
    warnings.push(`TOOL INVENTORY DIFFERS ACROSS LANES — this run measures the toolkit, not the surface: ${detail}`);
  }
  const turnPairs = values((lane) => lane.maxTurns ?? null);
  if (!allEqual(turnPairs, (v) => String(v))) {
    warnings.push(`TURN BUDGET DIFFERS ACROSS LANES: ${turnPairs.map(([s, v]) => `${s}=${v === null ? "UNKNOWN (lane-owned budget)" : v}`).join(" | ")}`);
  }
  const isolationPairs = values((lane) => lane.isolation ?? null);
  if (!allEqual(isolationPairs, (v) => String(v))) {
    warnings.push(`EXECUTION ISOLATION DIFFERS ACROSS LANES: ${isolationPairs.map(([s, v]) => `${s}=${v ?? "unknown"}`).join(" | ")}`);
  }
  const approvalPairs = values((lane) => lane.approvalPolicy ?? null);
  if (!allEqual(approvalPairs, (v) => String(v))) {
    warnings.push(`APPROVAL POSTURE DIFFERS ACROSS LANES: ${approvalPairs.map(([s, v]) => `${s}=${v ?? "unknown"}`).join(" | ")}`);
  }
  return { comparable: warnings.length === 0, warnings, lanes };
}

// --- per-task duration (D4): never present a batch number as a per-task number -------------------

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * The per-task duration of a TUI ledger row, or an explicit batch-level admission.
 *
 * batch-drive's public row (batch-drive.mjs:3801-3860) carries no per-task wall clock, so in practice
 * this returns `{durationMs: null, durationScope: "batch"}` and the batch number is reported SEPARATELY
 * as `batchDurationMs`. It reads a per-task field the moment one exists rather than guessing.
 */
export function tuiRowDuration(row, batchDurationMs = null) {
  const direct = finiteNumber(row?.durationMs) ?? finiteNumber(row?.campaign?.duration_ms) ?? finiteNumber(row?.timing?.durationMs);
  if (direct !== null) return { durationMs: direct, durationScope: "task", batchDurationMs: finiteNumber(batchDurationMs) };
  const start = Date.parse(String(row?.startedAt ?? ""));
  const end = Date.parse(String(row?.finishedAt ?? row?.completedAt ?? ""));
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return { durationMs: end - start, durationScope: "task", batchDurationMs: finiteNumber(batchDurationMs) };
  }
  return { durationMs: null, durationScope: "batch", batchDurationMs: finiteNumber(batchDurationMs) };
}

// --- TUI child environment (D5): explicit allowlist, no inherited harness knobs -------------------

/**
 * The ONLY host variables the TUI lane inherits. Everything else — in particular every inherited
 * TUI_SIM_* / OMEGA_TB_* knob — is dropped: TUI_SIM_BACKEND could swap the real provider for a mock
 * (batch-drive.mjs:257-260) and TUI_SIM_RESULT_BASENAME (batch-lane-pool.mjs:99) could move the ledger
 * this lane then reads. Neither may arrive by accident.
 */
export const TUI_ENV_ALLOWLIST = Object.freeze([
  "PATH", "HOME", "SHELL", "USER", "LOGNAME", "TMPDIR", "TMP", "TEMP", "TZ",
  "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TERMINFO", "COLORTERM",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT", "DOCKER_DEFAULT_PLATFORM",
  "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
  "CODEX_HOME", "OMEGA_HOME",
  // Isolation + transport knobs that can only make the run CHEAPER or more pinned. Dropping
  // TUI_SIM_SANDBOX_IMAGE / _NO_BUILD would make the lane rebuild the model sandbox image, which the
  // disk budget forbids. None of these can substitute a provider, move the ledger, or fake a task.
  "TUI_SIM_SANDBOX_IMAGE", "TUI_SIM_SANDBOX_NO_BUILD", "TUI_SIM_VM_FLOOR_MB", "TUI_SIM_COLS", "TUI_SIM_ROWS",
  "TUI_SIM_CODEX_FETCH_RETRIES", "OMEGA_CODEX_FORCE_HTTP1", "OMEGA_CODEX_FETCH_RETRIES",
]);

/** Knobs that must NEVER be inherited: each one can change WHAT ran or WHERE the ledger landed. */
export const TUI_ENV_NEVER_INHERIT = Object.freeze([
  "TUI_SIM_BACKEND", "TUI_SIM_RESULT_BASENAME", "TUI_SIM_RUN_DIR", "TUI_SIM_WORKSPACE_DIR",
  "TUI_SIM_OUTPUT_ROOT", "TUI_SIM_MODEL_ISOLATION", "TUI_SIM_FIXTURE_PLAN_ONLY", "TUI_SIM_BATCH_WIDTH",
]);

/** Mirrors isMockCampaignProvider (batch-drive.mjs:257-260) without importing that module. */
export function isMockBackendName(backend) {
  const value = String(backend ?? "").trim().toLowerCase();
  return value === "echo" || value.includes("probe") || value.includes("mock") || value.includes("fixture");
}

/** A pilot that silently graded a mock provider would publish fiction. Abort instead. */
export function assertRealCampaignBackend(backend) {
  const value = String(backend ?? "").trim();
  if (value.length === 0) throw new Error("refusing to run the TUI lane with an empty TUI_SIM_BACKEND");
  if (isMockBackendName(value)) throw new Error(`refusing to grade a MOCK provider: TUI_SIM_BACKEND=${value}`);
  return value;
}

/**
 * Build the TUI child's environment from an explicit allowlist plus this pilot's own overrides.
 * Returns the env AND the harness knobs that were dropped, so the artifact can disclose them.
 */
export function buildTuiChildEnv(baseEnv, overrides = {}) {
  const env = {};
  for (const key of TUI_ENV_ALLOWLIST) {
    const value = baseEnv?.[key];
    if (typeof value === "string") env[key] = value;
  }
  const harnessKeys = Object.keys(baseEnv ?? {}).filter((key) => /^(?:TUI_SIM_|OMEGA_)/u.test(key) && !Object.hasOwn(env, key));
  const dropped = harnessKeys.filter((key) => !Object.hasOwn(overrides, key)).sort();
  const overridden = harnessKeys.filter((key) => Object.hasOwn(overrides, key)).sort();
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === "string") env[key] = value;
  }
  return { env, dropped, overridden };
}

// --- grading: ONE evaluator path for every surface, pure {task, answer} (+ a lease for coding) ---

let evaluatorsPromise = null;
function evaluators() {
  evaluatorsPromise ??= (async () => ({
    ...(await import(resolve(HERE, "bfcl-evaluator.mjs"))),
    ...(await import(resolve(HERE, "browsecomp-evaluator.mjs"))),
    ...(await import(resolve(HERE, "coding-bench-environment.mjs"))),
  }))();
  return evaluatorsPromise;
}

/** Grade one answer. Returns {status: "graded"|"ungraded", pass, excluded, oracle?, error?}. */
export async function gradeAnswer(task, answer, { workspace = tmpdir() } = {}) {
  const ev = await evaluators();
  const ungraded = (error, oracle) => ({ status: "ungraded", pass: null, excluded: true, error, ...(oracle !== undefined ? { oracle } : {}) });
  if (ev.isCodingBenchTask(task)) {
    // pull:false honours the no-image-pulls constraint; the pinned grading image is already local.
    const ctx = ev.provisionCodingBenchEnvironment(task, workspace, { pull: false });
    // A grader that never became ready is NOT a wrong answer: exclude rather than bank a false FAIL.
    if (ctx?.status !== "ready") return ungraded(`coding-bench grading environment not ready: ${ctx?.error ?? "unknown"}`);
    try {
      const oracle = ev.evaluateCodingBenchTask(task, ctx, { answer });
      const verdict = classifyOracle(oracle);
      if (verdict.status === "ungraded") return ungraded(oracle?.error ?? verdict.reason, oracle);
      return { status: "graded", pass: verdict.pass, excluded: false, oracle };
    } finally {
      try { ev.destroyCodingBenchEnvironment(ctx); } catch { /* teardown is best-effort */ }
    }
  }
  const oracle = ev.evaluateBfclTask(task, { answer }) ?? ev.evaluateBrowseCompTask(task, { answer });
  if (oracle === undefined) return ungraded(`no evaluator for family ${String(task?.family)}`);
  const verdict = classifyOracle(oracle);
  // Fail-closed / contested / never-ran: excluded from every pass rate, exactly like a missing answer.
  if (verdict.status === "ungraded") return ungraded(oracle?.error ?? verdict.reason, oracle);
  return { status: "graded", pass: verdict.pass, excluded: false, oracle };
}

// --- surface: tui (batch-drive.mjs UNCHANGED, isolated run dir, answer from its private ledger) --

function runTuiSurface(specPath, outDir) {
  const runDir = resolve(outDir, "tui", "runs");
  const workspaceDir = resolve(outDir, "tui", "ws");
  for (const dir of [runDir, workspaceDir]) mkdirSync(dir, { recursive: true });
  const backend = assertRealCampaignBackend(process.env.TUI_SIM_BACKEND ?? "codex"); // ABORTS on a mock
  const { env, dropped, overridden } = buildTuiChildEnv(process.env, {
    TUI_SIM_BACKEND: backend,
    TUI_SIM_MODEL_ISOLATION: "docker", // any other value THROWS (model-isolation.mjs:579-583)
    TUI_SIM_RUN_DIR: runDir,           // this run dir ONLY — never a campaign one
    TUI_SIM_WORKSPACE_DIR: workspaceDir,
  });
  const argv = [resolve(HERE, "batch-drive.mjs"), specPath, "surface-pilot", "--model", MODEL];
  const child = spawnSync(process.execPath, argv, { cwd: HERE, stdio: "inherit", env });
  const ledgerPath = resolve(runDir, ".private", "result.json");
  const exitError = child.error?.message ?? (child.status === 0 ? null : `batch-drive exited ${child.status}`);
  if (!existsSync(ledgerPath)) {
    return { rows: new Map(), error: exitError ?? "batch-drive wrote no private ledger", ledgerPath, backend, droppedEnv: dropped, overriddenEnv: overridden };
  }
  const rows = new Map();
  for (const row of JSON.parse(readFileSync(ledgerPath, "utf8")).results ?? []) {
    rows.set(row.id, {
      answer: typeof row.answer === "string" ? row.answer : undefined, // the key is OMITTED when empty
      answerSource: row.answerEvidence?.source ?? null, // "rendered-frames" = the TUI glyph parser
      harnessReason: row.summary?.reason ?? null, executed: row.campaign?.executed ?? null,
      providerMock: row.campaign?.provider?.mock ?? null,
      raw: row,
    });
  }
  return { rows, error: exitError, ledgerPath, backend, droppedEnv: dropped, overriddenEnv: overridden };
}

// --- surfaces: managed / browser (one in-process agent loop, two assemblies) ---------------------

function codexAuth() {
  const file = resolve(process.env.CODEX_HOME?.trim() || resolve(homedir(), ".codex"), "auth.json");
  const auth = JSON.parse(readFileSync(file, "utf8"));
  const usable = auth.auth_mode === "chatgpt" && auth.tokens?.access_token && auth.tokens?.account_id;
  if (!usable) throw new Error(`Codex auth.json at ${file} is not a usable ChatGPT-subscription credential`);
  return auth;
}

async function loadManagedRuntime() {
  const core = await import(resolve(REPO_ROOT, "packages/core/dist/index.js"));
  const { createAgentLoopExecutor } = await import(
    resolve(REPO_ROOT, "packages/core/dist/harness-os/managed/agent-loop/executor.js")
  );
  const authState = { unauthorized: false };
  const provider = new core.StructuredResponsesProvider({
    id: MODEL, model: MODEL, baseUrl: "https://chatgpt.com/backend-api/codex", apiKey: "omega-managed-oauth",
    ...core.codexResponsesTransportFlags(MODEL), // MANDATORY spread (carries supportsTemperature:false)
    defaultHeaders: { originator: "codex_cli_rs", "OpenAI-Beta": "responses=experimental" },
    fetch: async (input, init) => {
      const auth = codexAuth(); // re-read per request: this OAuth token has no refresh path
      const headers = new Headers(init?.headers ?? {});
      headers.set("Authorization", `Bearer ${auth.tokens.access_token}`);
      headers.set("chatgpt-account-id", auth.tokens.account_id);
      const response = await fetch(input, { ...(init ?? {}), headers });
      if (response.status === 401 || response.status === 403) authState.unauthorized = true;
      return response;
    },
  });
  return { core, createAgentLoopExecutor, provider, authState };
}

/**
 * Mount the browser tools through a handle we can actually CLOSE.
 *
 * createOmegaBrowserTools (index.ts:3129-3134) builds the provider internally and returns only
 * ToolDefinition[], so its close() (index.ts:1974) is unreachable and every task would strand a
 * headless chromium. The provider factory and the tool builder are BOTH exported, so we construct the
 * provider ourselves and dispose it per task. If a dist ever lacks them we say the leak out loud.
 */
async function loadBrowserTools() {
  const dist = resolve(REPO_ROOT, "packages/browser-tools-provider/dist/index.js");
  if (!existsSync(dist)) return { supported: false, reason: `browser-tools-provider dist is absent at ${dist}` };
  const mod = await import(dist);
  if (typeof mod.createOmegaBrowserTools !== "function") return { supported: false, reason: "createOmegaBrowserTools is not exported by the dist" };
  if (mod.chromiumExecutableAvailable?.() !== true) return { supported: false, reason: "no Playwright chromium executable is installed on this host" };
  // screenshot:false — screenshots default ON (index.ts:766) and would push base64 PNGs into context.
  const options = { headless: true, screenshot: false };
  const disposable = typeof mod.createOmegaPlaywrightBrowserToolsProvider === "function"
    && typeof mod.createBrowserToolsForProvider === "function";
  if (!disposable) {
    return {
      supported: true, teardown: "NONE",
      leakWarning: "browser-tools-provider dist exposes no provider handle: every browser task LEAKS one headless chromium until this process exits",
      open: () => ({ tools: mod.createOmegaBrowserTools(options), close: async () => {} }),
    };
  }
  return {
    supported: true, teardown: "provider.close() per task", leakWarning: null,
    open: () => {
      const provider = mod.createOmegaPlaywrightBrowserToolsProvider(options);
      return {
        tools: mod.createBrowserToolsForProvider(provider, options),
        close: async () => { await provider.close?.(); },
      };
    },
  };
}

// --- the managed/browser sandbox: a REAL bounded exec, confined to the drive's own workspace ------

const EXEC_TIMEOUT_MS = 120_000;
const EXEC_MAX_OUTPUT_CHARS = 200_000;
const EXEC_ENV_ALLOWLIST = Object.freeze(["PATH", "HOME", "SHELL", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "TZ", "TERM"]);

/**
 * Exec for the in-process lanes. It really runs the command (a stub returning exit 0 with empty output
 * would make every shell tool lie), confined to the drive's fresh mkdtemp workspace, with an explicit
 * env, an output cap, and a PROCESS-GROUP kill on timeout so a grandchild holding the pipe cannot hang
 * the drive.
 *
 * NOT container isolation: this is a host process. That asymmetry against the TUI lane (which runs
 * under TUI_SIM_MODEL_ISOLATION=docker) is recorded per lane and warned about.
 */
export function hostExec(rootDir) {
  return async (workspace, command, onOutput) => {
    const started = Date.now();
    const env = { ...Object.fromEntries(EXEC_ENV_ALLOWLIST.map((k) => [k, process.env[k]]).filter(([, v]) => typeof v === "string")), ...(command.env ?? {}) };
    const timeoutMs = command.timeoutMs ?? EXEC_TIMEOUT_MS;
    // CONFINEMENT IS ENFORCED HERE, NOT ASSUMED.
    //
    // The previous line was `command.cwd ?? workspace?.rootDir ?? rootDir`, which honoured a
    // MODEL-SUPPLIED ABSOLUTE PATH verbatim while the docstring above claimed the exec was
    // "confined to the drive's fresh mkdtemp workspace". It was not. Combined with an
    // auto-approved toolkit and HOME on the env allowlist, that let a pilot lane write anywhere
    // the operator can — including the LIVE campaign ledger, whose durable rows are never
    // retried. Three independent verifiers flagged it; the guard below is why it cannot happen.
    //
    // A cwd outside the workspace is a REFUSAL, not a silent rewrite: silently relocating the
    // command would make the tool lie about where it ran, which is the class of defect this
    // pilot exists to detect.
    const confineRoot = resolve(workspace?.rootDir ?? rootDir);
    const requestedCwd = resolve(command.cwd ?? confineRoot);
    if (requestedCwd !== confineRoot && !requestedCwd.startsWith(`${confineRoot}${sep}`)) {
      return {
        exitCode: 126,
        stdout: "",
        stderr: `refused: cwd ${requestedCwd} is outside the lane workspace ${confineRoot}`,
        timedOut: false,
        durationMs: Date.now() - started,
      };
    }
    const cwd = requestedCwd;
    return new Promise((settleExec) => {
      let child;
      try {
        child = spawn(command.command, [...(command.args ?? [])], { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      } catch (error) {
        settleExec({ exitCode: 127, stdout: "", stderr: String(error?.message ?? error), timedOut: false, durationMs: Date.now() - started });
        return;
      }
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
      }, timeoutMs);
      const collect = (stream) => (chunk) => {
        const text = String(chunk);
        if (stream === "stdout") stdout = `${stdout}${text}`.slice(0, EXEC_MAX_OUTPUT_CHARS);
        else stderr = `${stderr}${text}`.slice(0, EXEC_MAX_OUTPUT_CHARS);
        onOutput?.({ stream, data: text });
      };
      child.stdout?.on("data", collect("stdout"));
      child.stderr?.on("data", collect("stderr"));
      child.stdin?.end(command.stdin ?? "");
      child.on("error", (error) => {
        clearTimeout(timer);
        settleExec({ exitCode: 127, stdout, stderr: `${stderr}${error.message}`, timedOut, durationMs: Date.now() - started });
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        settleExec({ exitCode: code ?? (signal !== null ? 137 : 1), stdout, stderr, timedOut, durationMs: Date.now() - started });
      });
    });
  };
}

/** One in-process drive of the agent loop. `browserSession` non-null selects the browser assembly. */
async function driveAgentLoop(task, runtime, { browserSession = null, maxTurns = SURFACE_MAX_TURNS } = {}) {
  const { core, createAgentLoopExecutor, provider } = runtime;
  const id = `surface-pilot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const agentId = "surface-pilot-agent";
  const rootDir = await mkdtemp(resolve(tmpdir(), "omega-surface-pilot-")); // FRESH per drive
  const now = new Date().toISOString();
  const usage = [];
  const record = {
    protocol: core.OMEGA_AGENT_TASK_PROTOCOL, id, agentId, title: "surface-pilot", status: "running",
    input: { kind: "agent-goal", goal: String(task.turns?.[0] ?? "") }, // the prompt (executor.ts:1793)
    lineage: { protocol: core.OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: `tree-${id}`, rootTaskId: id, nodeId: "root", kind: "root", depth: 0, dependencies: [] },
    cursor: 0, approvedStepIndexes: [], stepResults: [], approvals: [],
    spend: { costUsd: 0, tokens: 0 }, createdAt: now, updatedAt: now,
  };
  const spec = core.createManagedAgentSpec({
    id: agentId, name: "Surface Pilot",
    purpose: "Answer the task directly and end with the final answer as plain text.",
    accountId: "account-surface-pilot",
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: "scope-surface-pilot", scope: "process", agentId },
    sandboxPolicy: { kind: "local" }, // MUST equal ctx.sandbox.kind (sandbox-adapter.ts:103-125)
    // shell/file_write/browser_* are risk:"high": "deny" would refuse every one of them and hand this
    // lane an empty toolkit, so both in-process lanes route through the approval bridge instead
    // (executor.ts:1534-1537 -> ctx.requestApproval) with the SAME posture.
    approvalPolicy: { riskyActions: "require_approval" },
  });
  const ctx = {
    task: record, spec,
    workspace: { id: `ws-${id}`, rootDir, providerId: "local", createdAt: now },
    sandbox: {
      kind: "local", supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("unused"); },
      destroyWorkspace: async () => {}, collectArtifacts: async () => [],
      exec: hostExec(rootDir),
    },
    artifacts: undefined,
    appendMemory: () => ({ id: "m1" }),
    recallMemory: async (input) => ({ protocol: "omega-memory-pack/v0", packedAt: now, tokenBudget: input?.tokenBudget ?? 1024, tokensUsed: 0, items: [], dropped: [] }),
    verify: async () => { throw new Error("unused"); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {}, // no-op: this pilot writes NOTHING durable
    recordModelAttempt: async () => "created",
    recordModelUsage: async (entry) => { usage.push(entry); return "created"; }, // the only real accounting
  };
  // THE SAME core toolkit in both in-process lanes; the browser lane adds the browser tools on top.
  // The runtime binds these to createManagedRuntimeSandbox(ctx) itself (executor.ts:1554), which is
  // why the toolkit needs no sandbox argument here.
  const toolNames = [];
  const buildTools = () => {
    const tools = [...core.createCoreAgentToolkit({ cwd: rootDir }), ...(browserSession?.tools ?? [])];
    toolNames.splice(0, toolNames.length, ...tools.map((tool) => tool.name));
    return tools;
  };
  const executor = createAgentLoopExecutor({ provider, buildTools, maxTurns });
  try {
    const outcome = await executor.executeTask(ctx);
    return {
      answer: outcome.result?.finalMessage?.text, // executor.ts:1940 -> :1945; may be undefined
      kind: outcome.kind,
      failureCode: outcome.result?.failureCode ?? null,
      failureReason: outcome.result?.failureReason ?? null,
      modelCalls: usage.length,
      // result.spend is ALWAYS zero on this construction (no spendLedger) — usage is the honest source.
      totalTokens: usage.reduce((n, u) => n + (u.totalTokens ?? 0), 0),
      attestation: outcome.result?.executionCompositionAttestation ?? null,
      toolNames: [...toolNames],
    };
  } finally {
    await rm(rootDir, { recursive: true, force: true }).catch(() => {});
  }
}

// --- driver -------------------------------------------------------------------------------------

const BROWSER_CAVEAT = "a composed browser agent has NO grounding/anti-fabrication gate: browser-grounding.ts and "
  + "browser-completion-guard.ts are TUI product code (packages/cli/src/chat/tui/), wired only in live-controller.ts. "
  + "Browser-surface numbers are NOT transferable to the TUI.";

function cell(task, surface, patch) {
  return {
    taskId: task.id, family: task.family ?? null, surface, status: "error", answer: null, graded: null,
    durationMs: null, durationScope: null, error: null, ...patch,
  };
}

/** Classify then (only if there IS an answer) grade. A no-answer is never handed to an evaluator. */
async function settle(task, surface, rawAnswer, timing, outDir, extra = {}) {
  const classified = classifyAnswer(rawAnswer);
  if (classified.status === "no-answer") return cell(task, surface, { status: "no-answer", ...timing, error: extra.failureReason ?? classified.reason, ...extra });
  const graded = await gradeAnswer(task, classified.answer, { workspace: outDir });
  // "ungraded" (fail-closed / never-ran grader) is an INFRASTRUCTURE fact, never a wrong answer.
  const status = graded.status === "graded" ? "graded" : "ungraded";
  return cell(task, surface, { status, answer: classified.answer, graded, ...timing, ...(status === "ungraded" ? { error: graded.error } : {}), ...extra });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const specPath = resolve(args.specPath);
  const outDir = assertSafeOutDir(args.outDir ?? resolve(process.cwd(), `surface-pilot-${Date.now()}`));
  mkdirSync(outDir, { recursive: true });
  const spec = JSON.parse(readFileSync(specPath, "utf8"));
  if (!Array.isArray(spec)) throw new TypeError("spec must be the JSON array select-batch.mjs emits");
  const cells = [];
  const notes = [];
  const lanes = {};

  if (args.surfaces.includes("tui")) {
    const t0 = Date.now();
    const { rows, error, ledgerPath, backend, droppedEnv, overriddenEnv } = runTuiSurface(specPath, outDir);
    const batchDurationMs = Date.now() - t0;
    notes.push({ surface: "tui", ledgerPath, harnessError: error, backend, droppedEnv, overriddenEnv, batchDurationMs });
    lanes.tui = {
      // DECLARED, NOT OBSERVED — and labelled as such so a reader cannot mistake it for a measurement.
      //
      // The in-process lanes report the tool list they actually built. This lane cannot: batch-drive
      // composes per family (modelIsolationPolicy, batch-drive.mjs:1584) inside a child process, and
      // the ledger rows it returns do not carry the mounted inventory. Printing CORE_MODEL_TOOLS as
      // though it were observed would be a fabricated fact sitting beside real ones — the exact
      // failure this pilot exists to catch. Until the row carries its own inventory, the honest
      // artifact says "this is the allowlist, not a reading of what ran".
      toolNames: [...CORE_MODEL_TOOLS], toolNamesObserved: false,
      toolSource: "DECLARED: CORE_MODEL_TOOLS allowlist (model-isolation.mjs:48) — not read from the run; batch-drive composes per family at batch-drive.mjs:1584",
      maxTurns: null, maxTurnsSource: "batch-drive's own continuation budget — not settable from this pilot",
      isolation: "docker (TUI_SIM_MODEL_ISOLATION)", approvalPolicy: "batch-drive product policy",
    };
    for (const task of spec) {
      const row = rows.get(task.id);
      if (row === undefined) {
        cells.push(cell(task, "tui", { status: "error", durationMs: null, durationScope: "batch", batchDurationMs, error: error ?? "task absent from the private ledger" }));
        continue;
      }
      if (row.providerMock === true) throw new Error(`TUI lane ran a MOCK provider for ${task.id} — refusing to grade fiction`);
      const meta = { answerSource: row.answerSource, harnessReason: row.harnessReason, executed: row.executed };
      cells.push(await settle(task, "tui", row.answer, tuiRowDuration(row.raw, batchDurationMs), outDir, meta));
    }
  }

  let runtime = null;
  if (args.surfaces.some((s) => s === "managed" || s === "browser")) {
    try { runtime = await loadManagedRuntime(); } catch (error) { notes.push({ surface: "agent-loop", loadError: error.message }); }
  }
  let browser = { supported: false, reason: "browser surface not requested" };
  if (args.surfaces.includes("browser")) {
    try { browser = await loadBrowserTools(); } catch (error) { browser = { supported: false, reason: `browser tools failed to load: ${error.message}` }; }
    notes.push({ surface: "browser", supported: browser.supported, reason: browser.reason ?? null, teardown: browser.teardown ?? null, leakWarning: browser.leakWarning ?? null, caveat: BROWSER_CAVEAT });
    if (browser.leakWarning) console.error(`[surface-pilot] WARNING: ${browser.leakWarning}`);
  }

  for (const surface of ["managed", "browser"]) {
    if (!args.surfaces.includes(surface)) continue;
    const loadError = notes.find((n) => n.loadError)?.loadError ?? "managed runtime unavailable";
    const unsupported = surface === "browser" && !browser.supported ? browser.reason : runtime === null ? loadError : null;
    if (unsupported !== null) {
      for (const task of spec) cells.push(cell(task, surface, { status: "unsupported", error: unsupported }));
      continue;
    }
    let aborted = null;
    // SERIAL by construction: the browser lane opens exactly one chromium at a time and closes it
    // before the next task, so a whole batch can never hold more than one headless browser.
    for (const task of spec) {
      if (aborted !== null) { cells.push(cell(task, surface, { status: "error", error: `surface aborted: ${aborted}` })); continue; }
      const t0 = Date.now();
      let drive;
      let session = null;
      try {
        // Opened here and closed in `finally`: exactly one browser is alive at a time, and it is
        // disposed before the next task even when the drive throws.
        if (surface === "browser") session = browser.open();
        drive = await driveAgentLoop(task, runtime, { browserSession: session, maxTurns: SURFACE_MAX_TURNS });
      } catch (error) {
        cells.push(cell(task, surface, { status: "error", durationMs: Date.now() - t0, durationScope: "task", error: error.message }));
        if (runtime.authState.unauthorized) aborted = "codex OAuth returned 401/403 — refresh ~/.codex/auth.json";
        continue;
      } finally {
        if (session !== null) {
          await session.close().catch((error) => console.error(`[surface-pilot] browser teardown failed: ${error?.message ?? error}`));
        }
      }
      if (runtime.authState.unauthorized) aborted = "codex OAuth returned 401/403 — refresh ~/.codex/auth.json";
      lanes[surface] ??= {
        toolNames: drive.toolNames, toolNamesObserved: true, toolSource: `createCoreAgentToolkit${surface === "browser" ? " + browser-tools-provider" : ""}`,
        maxTurns: SURFACE_MAX_TURNS, maxTurnsSource: "SURFACE_MAX_TURNS",
        isolation: "host process (no container)", approvalPolicy: "require_approval (auto-approved)",
      };
      const meta = { kind: drive.kind, failureCode: drive.failureCode, failureReason: drive.failureReason, modelCalls: drive.modelCalls, totalTokens: drive.totalTokens };
      cells.push(await settle(task, surface, drive.answer, { durationMs: Date.now() - t0, durationScope: "task" }, outDir, meta));
    }
  }

  const comparability = summarizeLaneComparability(lanes);
  for (const warning of comparability.warnings) console.error(`[surface-pilot] NOT COMPARABLE: ${warning}`);

  const artifact = {
    kind: ARTIFACT_KIND, durable: false, generatedAt: new Date().toISOString(),
    note: "COMPARABLE, NOT DURABLE — these rows carry no PTY evidence and must never be merged into a campaign ledger.",
    specPath, outDir, model: MODEL, surfaces: args.surfaces, taskCount: spec.length,
    lanes, comparability, cells, summary: summarizeComparison(cells), notes,
  };
  const artifactPath = resolve(outDir, "surface-comparison.json");
  writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ artifactPath, surfaces: artifact.summary.surfaces, agreement: artifact.summary.agreement, comparability }, null, 2));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => { console.error(error?.stack ?? String(error)); process.exitCode = 1; });
}
