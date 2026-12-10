// Berkeley Function-Calling Leaderboard (BFCL) AST grading.
//
// One concern: grade a BFCL single-turn AST task by handing the model's textual
// final answer to the OFFICIAL BFCL checker in the pinned gorilla checkout, via a
// small Python subprocess shim (bfcl-ast-shim.py). This module never reimplements
// the checker and never reads the possible-answer (ground-truth) files: the shim
// is the sole reader of ground truth and the sole authority for the content hash,
// so oracle results carry only pass/fail + a safe error-type label, never gold
// values. Possible-answer material stays operator-side on disk.
//
// The Node builder side reads only the (non-secret) question files to render
// turns and pairs them with content hashes from the shim's manifest mode.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const BFCL_FAMILY = "bfcl";
export const BFCL_AST_KIND = "bfcl-ast/v1";
export const BFCL_RUNTIME = "bfcl-ast-task-runtime/v1";
export const BFCL_VERSION_PREFIX = "BFCL_v4";
export const BFCL_MODEL_NAME = "omega-prompting";
export const BFCL_ROOT_ENV = "TUI_SIM_BFCL_ROOT";
export const BFCL_PYTHON_ENV = "TUI_SIM_BFCL_PYTHON";
export const BFCL_SHIM_ENV = "TUI_SIM_BFCL_SHIM";

// The ten single-turn AST categories: official ast_checker + possible_answer
// files, all gradeable with a fully-local deterministic checker. Language per
// BFCL's own is_java/is_js rules.
export const BFCL_AST_CATEGORIES = Object.freeze({
  simple_python: "python",
  simple_java: "java",
  simple_javascript: "javascript",
  multiple: "python",
  parallel: "python",
  parallel_multiple: "python",
  live_simple: "python",
  live_multiple: "python",
  live_parallel: "python",
  live_parallel_multiple: "python",
});

const CATEGORY_PATTERN = /^[a-z][a-z0-9_]{0,60}$/u;
const SOURCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;

const here = resolve(fileURLToPath(import.meta.url), "..");
// pty-harness -> tui-real-simulation -> programs -> docs -> omega (checkout root).
const OMEGA_ROOT = resolve(here, "..", "..", "..", "..");
const DEFAULT_BFCL_ROOT = resolve(
  OMEGA_ROOT,
  "research",
  "repos",
  "gorilla",
  "berkeley-function-call-leaderboard",
);
const DEFAULT_BFCL_VENV_PYTHON = resolve(
  homedir(),
  ".cache",
  "omega",
  "tui-real-simulation",
  "bfcl-venv",
  "bin",
  "python",
);
const DEFAULT_SHIM_PATH = resolve(here, "bfcl-ast-shim.py");

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isBfclTask(task) {
  return String(task?.family ?? "") === BFCL_FAMILY
    && (task?.evaluator?.kind === BFCL_AST_KIND || isRecord(task?.bfcl));
}

export function bfclLanguageForCategory(category) {
  const key = cleanText(category);
  if (key === undefined || !Object.hasOwn(BFCL_AST_CATEGORIES, key)) {
    throw new Error(`unsupported BFCL AST category: ${String(category)}`);
  }
  return BFCL_AST_CATEGORIES[key];
}

export function resolveBfclRoot(env = process.env) {
  return resolve(cleanText(env[BFCL_ROOT_ENV]) ?? DEFAULT_BFCL_ROOT);
}

export function resolveBfclPython(env = process.env) {
  return resolve(cleanText(env[BFCL_PYTHON_ENV]) ?? DEFAULT_BFCL_VENV_PYTHON);
}

export function resolveBfclShim(env = process.env) {
  return resolve(cleanText(env[BFCL_SHIM_ENV]) ?? DEFAULT_SHIM_PATH);
}

export function bfclCategoryDataPaths(bfclRoot, category) {
  if (!CATEGORY_PATTERN.test(String(category))) {
    throw new Error(`invalid BFCL category: ${String(category)}`);
  }
  const dataDir = resolve(bfclRoot, "bfcl_eval", "data");
  return {
    dataDir,
    questionPath: resolve(dataDir, `${BFCL_VERSION_PREFIX}_${category}.json`),
    possibleAnswerPath: resolve(dataDir, "possible_answer", `${BFCL_VERSION_PREFIX}_${category}.json`),
  };
}

/**
 * Read only the (non-secret) question entries for a category. Possible-answer
 * files are never touched here; the shim owns them.
 */
export function readBfclCategoryQuestions(bfclRoot, category) {
  const { questionPath } = bfclCategoryDataPaths(bfclRoot, category);
  if (!existsSync(questionPath)) {
    throw new Error(`BFCL question file is missing: ${questionPath}`);
  }
  const rows = [];
  for (const line of readFileSync(questionPath, "utf8").split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    const entry = JSON.parse(line);
    const sourceId = cleanText(entry?.id);
    if (sourceId === undefined || !SOURCE_ID_PATTERN.test(sourceId)) {
      throw new Error(`BFCL ${category} entry has an invalid id`);
    }
    if (!Array.isArray(entry.function) || entry.function.length === 0) {
      throw new Error(`BFCL ${category} entry ${sourceId} has no function schema`);
    }
    if (!Array.isArray(entry.question) || entry.question.length === 0) {
      throw new Error(`BFCL ${category} entry ${sourceId} has no question`);
    }
    rows.push({
      sourceId,
      functionSchema: entry.function,
      // Single-turn AST: exactly one turn, so flatten its message list.
      messages: entry.question.flat(),
    });
  }
  return rows;
}

function runBfclShim(mode, request, options = {}) {
  const python = cleanText(options.python) ?? resolveBfclPython(options.env ?? process.env);
  const shim = cleanText(options.shim) ?? resolveBfclShim(options.env ?? process.env);
  if (typeof options.runShim === "function") return options.runShim(mode, request);
  if (!existsSync(python)) {
    return { ok: false, error: `BFCL grading interpreter is not installed: ${python}` };
  }
  if (!existsSync(shim)) {
    return { ok: false, error: `BFCL grading shim is missing: ${shim}` };
  }
  const run = spawnSync(python, [shim, mode], {
    input: JSON.stringify(request),
    encoding: "utf8",
    timeout: options.timeout ?? 120_000,
    maxBuffer: 32 * 1024 * 1024,
    env: options.childEnv ?? { ...process.env, PYTHONNOUSERSITE: "1" },
  });
  if (run.error !== undefined) {
    return { ok: false, error: `BFCL shim failed to launch: ${run.error.message}` };
  }
  const stdout = String(run.stdout ?? "").trim();
  if (stdout.length === 0) {
    return { ok: false, error: `BFCL shim produced no output (exit ${run.status}): ${String(run.stderr ?? "").slice(-400)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, error: `BFCL shim returned non-JSON output: ${stdout.slice(-400)}` };
  }
  return parsed;
}

/**
 * Content hashes (question + possible_answer material) for every task in the
 * given categories, computed by the shim. Used by the corpus builder to lock
 * grading material without the Node side ever reading ground truth.
 */
export function bfclManifest(bfclRoot, categories, options = {}) {
  const result = runBfclShim("manifest", { bfclRoot: resolve(bfclRoot), categories }, options);
  if (result?.ok !== true || !isRecord(result.categories)) {
    throw new Error(`BFCL manifest failed: ${result?.error ?? "unknown error"}`);
  }
  return result.categories;
}

function failedEvaluation(reason, extra = {}) {
  return {
    kind: BFCL_AST_KIND,
    required: true,
    pass: false,
    checks: [{ id: "bfcl_ast_checker_ran", pass: false, evidence: { failClosed: true } }],
    evidence: { evaluated: false, failClosed: true, referenceValuesRedacted: true, ...extra },
    error: reason,
  };
}

function bfclEvaluatorMetadata(task) {
  const evaluator = isRecord(task?.evaluator) ? task.evaluator : {};
  const bfcl = isRecord(task?.bfcl) ? task.bfcl : {};
  const category = cleanText(evaluator.bfclCategory) ?? cleanText(bfcl.category);
  const sourceId = cleanText(evaluator.sourceId) ?? cleanText(bfcl.sourceId);
  const contentSha256 = cleanText(evaluator.contentSha256) ?? cleanText(bfcl.contentSha256);
  const language = cleanText(evaluator.language) ?? cleanText(bfcl.language);
  return { category, sourceId, contentSha256, language };
}

/**
 * Grade a BFCL AST task from the model's textual final answer. Returns undefined
 * for non-BFCL tasks (so it composes in the oracle chain), an oracle otherwise.
 * A pass is decided solely by the official ast_checker; every error path fails
 * closed with pass:false, never a fabricated pass.
 */
export function evaluateBfclTask(task, { answer } = {}, options = {}) {
  if (!isBfclTask(task)) return undefined;
  const meta = bfclEvaluatorMetadata(task);
  if (meta.category === undefined || meta.sourceId === undefined) {
    return failedEvaluation("BFCL task record is missing evaluator.bfclCategory or evaluator.sourceId");
  }
  if (!Object.hasOwn(BFCL_AST_CATEGORIES, meta.category)) {
    return failedEvaluation(`BFCL category is not a supported AST category: ${meta.category}`);
  }
  if (meta.contentSha256 !== undefined && !SHA256_HEX.test(meta.contentSha256)) {
    return failedEvaluation("BFCL task record has an invalid locked content hash");
  }
  const bfclRoot = cleanText(options.bfclRoot) ?? resolveBfclRoot(options.env ?? process.env);
  const language = meta.language ?? BFCL_AST_CATEGORIES[meta.category];
  const source = `BFCL official ast_checker (${BFCL_VERSION_PREFIX} ${meta.category})`;

  const result = runBfclShim("grade", {
    bfclRoot,
    category: meta.category,
    sourceId: meta.sourceId,
    answer: typeof answer === "string" ? answer : "",
    modelName: BFCL_MODEL_NAME,
    ...(meta.contentSha256 !== undefined ? { lockedContentSha256: meta.contentSha256 } : {}),
  }, options);

  if (result?.ok !== true) {
    return failedEvaluation(result?.error ?? "BFCL grading shim did not run", { bfclCategory: meta.category });
  }
  if (result.driftOk === false) {
    return {
      kind: BFCL_AST_KIND,
      required: true,
      pass: false,
      checks: [{ id: "grading_material_unchanged", pass: false, evidence: { comparison: "bfcl-content-hash", referenceValuesRedacted: true } }],
      source,
      evidence: { evaluated: false, failClosed: true, referenceValuesRedacted: true, bfclCategory: meta.category },
      error: "BFCL grading material drifted from its locked content hash",
    };
  }

  const pass = result.valid === true;
  // errorType is a checker category label (e.g. "value_error:others"); it never
  // contains ground-truth values. decodePreview is the model's own decoded call.
  return {
    kind: BFCL_AST_KIND,
    required: true,
    pass,
    checks: [{
      id: "ast_checker",
      pass,
      evidence: { comparison: "bfcl-official-ast", referenceValuesRedacted: true },
    }],
    source,
    evidence: {
      evaluated: true,
      referenceValuesRedacted: true,
      bfclCategory: meta.category,
      language,
      errorType: pass ? null : cleanText(result.errorType) ?? "unknown",
      contentSha256: cleanText(result.contentSha256) ?? null,
      decodedPreview: cleanText(result.decodePreview) ?? "",
    },
  };
}

/**
 * Flag-gated operator-side gold self-check for corpus validation only. It asks
 * the shim to grade the documented gold call reconstructed from ground truth,
 * then a deliberately-wrong call. The receipt carries pass/fail statuses only.
 * Ground-truth reconstruction is robust for Python; Java/JavaScript textual
 * encodings are best-effort and reported honestly.
 */
export function runBfclGoldCheck(task, options = {}) {
  const env = options.env ?? process.env;
  if (options.confirmGold !== true && env.TUI_SIM_BFCL_GOLD !== "1") {
    throw new Error("BFCL gold self-check is gated: pass confirmGold or set TUI_SIM_BFCL_GOLD=1");
  }
  if (!isBfclTask(task)) throw new Error("BFCL gold self-check requires a BFCL task");
  const meta = bfclEvaluatorMetadata(task);
  const bfclRoot = cleanText(options.bfclRoot) ?? resolveBfclRoot(env);
  const gold = cleanText(options.goldAnswer);
  const wrong = cleanText(options.wrongAnswer) ?? "[__omega_bfcl_never_a_function__()]";
  if (gold === undefined) {
    throw new Error("BFCL gold self-check requires options.goldAnswer (the documented gold call)");
  }
  const goldOracle = evaluateBfclTask(task, { answer: gold }, { ...options, bfclRoot });
  const wrongOracle = evaluateBfclTask(task, { answer: wrong }, { ...options, bfclRoot });
  return {
    kind: "bfcl-ast-gold-check/v1",
    sourceId: meta.sourceId,
    bfclCategory: meta.category,
    goldPass: goldOracle?.pass === true,
    wrongPass: wrongOracle?.pass === true,
    pass: goldOracle?.pass === true && wrongOracle?.pass !== true,
    goldErrorType: goldOracle?.evidence?.errorType ?? null,
    wrongErrorType: wrongOracle?.evidence?.errorType ?? null,
  };
}

const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  // CLI: node bfcl-evaluator.mjs <category> <sourceId> <answer...>
  const [category, sourceId, ...answerParts] = process.argv.slice(2);
  if (category === undefined || sourceId === undefined) {
    console.error("usage: node bfcl-evaluator.mjs <category> <sourceId> <answer>");
    process.exit(2);
  }
  const task = {
    id: `bfcl-${category}-cli`,
    family: BFCL_FAMILY,
    evaluator: { kind: BFCL_AST_KIND, bfclCategory: category, sourceId, language: BFCL_AST_CATEGORIES[category] },
    bfcl: { category, sourceId },
  };
  const oracle = evaluateBfclTask(task, { answer: answerParts.join(" ") });
  console.log(JSON.stringify(oracle, null, 2));
  process.exitCode = oracle?.pass === true ? 0 : 1;
}
