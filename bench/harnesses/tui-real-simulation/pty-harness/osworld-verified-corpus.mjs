// OSWorld-Verified corpus builder — the 369 GUI-desktop tasks of the verified
// OSWorld benchmark (xlang-ai/OSWorld main repo, post-2025-07-28 verified line)
// as corpus records for the PTY harness.
//
// HONEST INTERFACE STANCE: grading is deterministic (each task ships an official
// evaluator config: state getters + metric functions + expected references), but
// the task INTERFACE is a full GUI desktop VM driven by computer-use mouse and
// keyboard. That interface is not wired into the TUI harness, so every record
// this builder produces is runnable:false with the precise unmet requirement.
// The official evaluator config is carried operator-side (redacted) so the
// moment a GUI-VM interface lands, evaluateOsworldStateCheck in
// osworld-verified-evaluator.mjs grades these records with no corpus rebuild.
//
// Usage:
//   node osworld-verified-corpus.mjs [--lock <lock.json>] [--root <osworld checkout>]
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const OSWORLD_VERIFIED_FAMILY = "osworld-verified";
export const OSWORLD_VERIFIED_RECORDS = 369;
export const OSWORLD_VERIFIED_RUNTIME = "osworld-verified-task-runtime/v1";
export const OSWORLD_VERIFIED_ORACLE_KIND = "osworld-state-check/v1";
export const OSWORLD_VERIFIED_ROOT_ENV = "TUI_SIM_OSWORLD_ROOT";
// The exact unmet requirement; select-batch and batch-drive treat any record
// carrying this reason as non-runnable until the GUI interface lands.
export const OSWORLD_VERIFIED_BLOCKED_REASON =
  "needs GUI-desktop VM + computer-use interface (not yet wired into TUI harness)";
// Matches select-batch timeoutFor(longRunning) parity with other long families.
export const OSWORLD_VERIFIED_TIMEOUT_MS = 230_000;

const here = dirname(fileURLToPath(import.meta.url));
// pty-harness -> tui-real-simulation -> programs -> docs -> omega checkout root.
const DEFAULT_CHECKOUT_ROOT = resolve(here, "..", "..", "..", "..", "research", "repos", "osworld");

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function requiredRecord(value, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function canonicalJson(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  throw new TypeError(`value is not JSON-compatible: ${String(value)}`);
}

export function defaultOsworldVerifiedLockPath() {
  return resolve(here, "source-locks", "osworld-verified.lock.json");
}

export function resolveOsworldCheckoutRoot(env = process.env) {
  const override = String(env[OSWORLD_VERIFIED_ROOT_ENV] ?? "").trim();
  return resolve(override.length > 0 ? override : DEFAULT_CHECKOUT_ROOT);
}

export function validateOsworldVerifiedLock(lock) {
  requiredRecord(lock, "OSWorld-Verified source lock");
  if (lock.schemaVersion !== 1) {
    throw new Error(`unsupported OSWorld-Verified lock schemaVersion ${String(lock.schemaVersion)}`);
  }
  const source = requiredRecord(lock.source, "OSWorld-Verified lock source");
  if (source.family !== OSWORLD_VERIFIED_FAMILY) {
    throw new Error(`OSWorld-Verified lock family must be ${OSWORLD_VERIFIED_FAMILY}`);
  }
  requiredString(source.repository, "OSWorld-Verified repository");
  if (!/^[a-f0-9]{40}$/u.test(String(source.commit ?? ""))) {
    throw new Error("OSWorld-Verified commit must be a 40-hex git sha");
  }
  const taskSet = requiredRecord(source.taskSet, "OSWorld-Verified taskSet lock");
  requiredString(taskSet.path, "OSWorld-Verified taskSet path");
  if (!/^[a-f0-9]{64}$/u.test(String(taskSet.sha256 ?? ""))) {
    throw new Error("OSWorld-Verified taskSet sha256 must be a sha256 hex digest");
  }
  if (taskSet.records !== OSWORLD_VERIFIED_RECORDS) {
    throw new Error(`OSWorld-Verified taskSet must lock exactly ${OSWORLD_VERIFIED_RECORDS} records`);
  }
  const taskFiles = requiredRecord(source.taskFiles, "OSWorld-Verified taskFiles lock");
  requiredString(taskFiles.root, "OSWorld-Verified taskFiles root");
  if (!/^[a-f0-9]{64}$/u.test(String(taskFiles.manifestSha256 ?? ""))) {
    throw new Error("OSWorld-Verified taskFiles manifestSha256 must be a sha256 hex digest");
  }
  requiredRecord(taskFiles.domains, "OSWorld-Verified taskFiles domains");
  return source;
}

function loadTaskSet(root, source) {
  const path = resolve(root, source.taskSet.path);
  if (!existsSync(path)) {
    throw new Error(`OSWorld-Verified task set not found at ${path}; clone ${source.repository} at ${source.commit} (or set ${OSWORLD_VERIFIED_ROOT_ENV})`);
  }
  const bytes = readFileSync(path);
  const actual = sha256(bytes);
  if (actual !== source.taskSet.sha256) {
    throw new Error(`OSWorld-Verified test_all.json drifted from the lock: expected ${source.taskSet.sha256}, got ${actual}`);
  }
  return requiredRecord(JSON.parse(bytes.toString("utf8")), "OSWorld-Verified test_all.json");
}

/**
 * Read and pin every task file listed in test_all.json. The aggregate manifest
 * hash (sorted `<domain>/<id>.json\n<sha256>\n` lines) must match the lock, so
 * a single drifted task file — including any drifted evaluator/expected
 * reference — fails the whole build loudly.
 */
function loadTaskFiles(root, source, taskSet) {
  const examplesRoot = resolve(root, "evaluation_examples", "examples");
  const manifestLines = [];
  const entries = [];
  for (const domain of Object.keys(taskSet).sort()) {
    const ids = taskSet[domain];
    if (!Array.isArray(ids)) throw new Error(`OSWorld-Verified test_all.json domain ${domain} is not a list`);
    const lockedCount = source.taskFiles.domains[domain];
    if (lockedCount !== ids.length) {
      throw new Error(`OSWorld-Verified domain ${domain} has ${ids.length} tasks but the lock pins ${String(lockedCount)}`);
    }
    for (const id of [...ids].sort()) {
      const taskId = requiredString(id, `OSWorld-Verified ${domain} task id`);
      const path = resolve(examplesRoot, domain, `${taskId}.json`);
      if (!existsSync(path)) throw new Error(`OSWorld-Verified task file missing: ${path}`);
      const bytes = readFileSync(path);
      manifestLines.push(`${domain}/${taskId}.json\n${sha256(bytes)}\n`);
      entries.push({ domain, taskId, raw: JSON.parse(bytes.toString("utf8")) });
    }
  }
  const manifestSha256 = sha256(manifestLines.join(""));
  if (manifestSha256 !== source.taskFiles.manifestSha256) {
    throw new Error(`OSWorld-Verified task-file manifest drifted from the lock: expected ${source.taskFiles.manifestSha256}, got ${manifestSha256}`);
  }
  return entries;
}

function evaluatorFuncList(evaluator) {
  return Array.isArray(evaluator.func) ? evaluator.func.map(String) : [String(evaluator.func)];
}

/**
 * Normalize one official OSWorld task file into a corpus record.
 *
 * The `osworld` block is the operator-side oracle material: the complete
 * official evaluator config (metric funcs, state getters, expected reference
 * getters, postconfig) plus the setup config. It is never rendered into turn
 * text and is redacted from public projections — expected reference values
 * (e.g. rule getters' `rules.expected`) are answers by construction. Infeasible
 * tasks keep their plain instruction: leaking "this is infeasible" into the
 * turn would hand the agent the expected FAIL answer.
 */
export function osworldVerifiedTask(entry, source) {
  const { domain, taskId, raw } = entry;
  requiredRecord(raw, `OSWorld-Verified ${domain}/${taskId}`);
  if (raw.id !== taskId) throw new Error(`OSWorld-Verified ${domain}/${taskId} file id mismatch: ${String(raw.id)}`);
  const instruction = requiredString(raw.instruction, `OSWorld-Verified ${taskId} instruction`);
  const evaluator = requiredRecord(raw.evaluator, `OSWorld-Verified ${taskId} evaluator`);
  const funcs = evaluatorFuncList(evaluator);
  if (funcs.length === 0 || funcs.some((name) => name.length === 0)) {
    throw new Error(`OSWorld-Verified ${taskId} has no evaluator func`);
  }
  const infeasible = funcs.length === 1 && funcs[0] === "infeasible";
  const configSteps = Array.isArray(raw.config) ? raw.config : [];
  const relatedApps = Array.isArray(raw.related_apps) ? raw.related_apps.map(String) : [];
  const turn = [
    "You are operating a full Ubuntu desktop GUI (mouse, keyboard, screen).",
    "Complete this task in the desktop environment exactly as asked; the outcome is verified by inspecting the resulting system state.",
    "If, after genuinely investigating, the request is impossible to satisfy in this environment, answer exactly FAIL.",
    "",
    instruction,
  ].join("\n");
  return {
    id: `osworld-verified-${taskId}`,
    family: OSWORLD_VERIFIED_FAMILY,
    benchlmKey: "osworldVerified",
    category: "gui-desktop",
    longRunning: true,
    timeout: OSWORLD_VERIFIED_TIMEOUT_MS,
    runnable: false,
    runnableReason: OSWORLD_VERIFIED_BLOCKED_REASON,
    turns: [turn],
    sourcePrompt: instruction,
    // Public-scope material fingerprint: instruction + setup + app surface.
    // Deliberately excludes the evaluator so no reference-derived material is
    // fingerprinted into public corpus projections.
    publicMaterialSha256: sha256(canonicalJson({
      taskId,
      instruction,
      config: configSteps,
      snapshot: raw.snapshot ?? null,
      relatedApps,
    })),
    osworld: {
      sourceTaskId: taskId,
      domain,
      snapshot: typeof raw.snapshot === "string" ? raw.snapshot : null,
      relatedApps,
      configSteps,
      infeasible,
      evaluator,
      proxy: raw.proxy === true,
      fixedIp: raw.fixed_ip === true,
      possibilityOfEnvChange: typeof raw.possibility_of_env_change === "string" ? raw.possibility_of_env_change : null,
      // Operator-side drift lock over the full official task file.
      officialTaskSha256: sha256(canonicalJson(raw)),
    },
    // Marker only: the reference material lives in `osworld.evaluator` above
    // and is operator-side by construction (never rendered into turns,
    // redacted from public receipts like the swe-bench/webarena families).
    oracle: {
      kind: OSWORLD_VERIFIED_ORACLE_KIND,
      operatorSide: true,
      redacted: true,
      grader: "evaluateOsworldStateCheck",
      referenceFields: ["osworld.evaluator"],
      funcs,
      conj: typeof evaluator.conj === "string" ? evaluator.conj : "and",
    },
    source: {
      dataset: source.dataset,
      repository: source.repository,
      revision: source.commit,
      sourceTaskId: taskId,
      domain,
    },
  };
}

/**
 * Build all 369 OSWorld-Verified corpus records from the pinned checkout.
 * Every record is runnable:false until a GUI-desktop VM + computer-use
 * interface is wired into the harness (see INTEGRATION-osworld-verified.md).
 */
export async function buildOsworldTasks(options = {}) {
  const lockPath = resolve(options.lockPath ?? defaultOsworldVerifiedLockPath());
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const source = validateOsworldVerifiedLock(lock);
  const root = resolve(options.checkoutRoot ?? resolveOsworldCheckoutRoot(options.env ?? process.env));
  const taskSet = loadTaskSet(root, source);
  const entries = loadTaskFiles(root, source, taskSet);

  const records = [];
  const ids = new Set();
  for (const entry of entries) {
    const task = osworldVerifiedTask(entry, source);
    if (ids.has(task.id)) throw new Error(`duplicate OSWorld-Verified id: ${task.id}`);
    ids.add(task.id);
    records.push(task);
  }
  if (records.length !== OSWORLD_VERIFIED_RECORDS) {
    throw new Error(`OSWorld-Verified produced ${records.length}/${OSWORLD_VERIFIED_RECORDS} records`);
  }
  return records;
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--lock") options.lockPath = args[++index];
    else if (arg === "--root") options.checkoutRoot = args[++index];
    else {
      console.error("usage: node osworld-verified-corpus.mjs [--lock file] [--root osworldCheckout]");
      process.exit(2);
    }
  }
  try {
    const records = await buildOsworldTasks(options);
    const infeasible = records.filter((task) => task.osworld.infeasible).length;
    const runnable = records.filter((task) => task.runnable === true).length;
    console.log(`[osworld-verified] ${records.length} records (${infeasible} official-infeasible), ${runnable} runnable`);
    console.log(`[osworld-verified] blocked reason: ${OSWORLD_VERIFIED_BLOCKED_REASON}`);
    console.log(`[osworld-verified] corpus sha256 ${sha256(JSON.stringify(records))}`);
  } catch (error) {
    console.error(`[osworld-verified] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
