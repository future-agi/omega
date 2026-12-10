// AssistantBench deterministic answer grader. AssistantBench answers are short
// real-web research strings/numbers/lists/dicts; the official metric is a
// deterministic `question_scorer` (DROP-style token F1 with optimal 1-1 bag
// alignment, numeric log-distance, dict F1) — no LLM judge anywhere.
//
// The official scorer depends on numpy + scipy (Hungarian assignment), so
// rather than re-derive it in JavaScript and risk divergence, this module
// invokes the pinned official scorer inside a cached Python venv and reduces its
// continuous accuracy to a deterministic pass/fail at a fixed threshold
// (default 1.0 == exact answer match). The continuous score is preserved in the
// evidence so nothing is lost.
//
// Source: AssistantBench/AssistantBench evaluation code (evaluator.py +
// evaluate_utils/*), staged operator-side under the corpus cache.
//
// One concern: answer scoring for the "assistantbench" family. Corpus building
// lives in diverse-agentic-corpus.mjs; runtime wiring is documented in
// INTEGRATION-diverse-agentic.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const ASSISTANTBENCH_FAMILY = "assistantbench";
export const ASSISTANTBENCH_SCORER_KIND = "assistantbench-question-scorer/v1";
export const ASSISTANTBENCH_DEFAULT_THRESHOLD = 1.0;

export const ASSISTANTBENCH_SCORER_SOURCE = Object.freeze({
  dataset: "AssistantBench/AssistantBench",
  scorer: "official evaluator.py question_scorer (DROP F1 + numeric log-distance + dict F1)",
  metric: "accuracy in [0,1]; pass iff accuracy >= threshold (default 1.0 exact match)",
});

// Operator-side staging locations (never model-visible). Overridable for tests.
export const ASSISTANTBENCH_VENV_ENV = "TUI_SIM_ASSISTANTBENCH_PYTHON";
export const ASSISTANTBENCH_OFFICIAL_DIR_ENV = "TUI_SIM_ASSISTANTBENCH_OFFICIAL_DIR";

function defaultCacheRoot(env) {
  return resolve(cleanText(env.TUI_SIM_CORPUS_CACHE) ?? resolve(homedir(), ".cache", "omega", "tui-real-simulation"));
}

export function defaultAssistantBenchPython(env = process.env) {
  return cleanText(env[ASSISTANTBENCH_VENV_ENV])
    ?? resolve(defaultCacheRoot(env), "assistantbench", "venv", "bin", "python");
}

export function defaultAssistantBenchOfficialDir(env = process.env) {
  return cleanText(env[ASSISTANTBENCH_OFFICIAL_DIR_ENV])
    ?? resolve(defaultCacheRoot(env), "assistantbench", "official-evaluation");
}

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function isAssistantBenchTask(task) {
  return String(task?.family ?? "") === ASSISTANTBENCH_FAMILY
    && task !== null && typeof task === "object";
}

/**
 * True when the official scorer can run in the current environment: the cached
 * venv interpreter and official-evaluation source tree both exist.
 */
export function assistantBenchScorerAvailable(env = process.env) {
  const python = defaultAssistantBenchPython(env);
  const officialDir = defaultAssistantBenchOfficialDir(env);
  return existsSync(python)
    && existsSync(resolve(officialDir, "evaluator.py"))
    && existsSync(resolve(officialDir, "evaluate_utils", "evaluate_factory.py"));
}

export function assistantBenchTaskIsRunnable(task, env = process.env) {
  if (!isAssistantBenchTask(task)) return true;
  if (task?.classification?.runnable === false) return false;
  return assistantBenchScorerAvailable(env);
}

// The driver aliases the official `evaluation` package onto the staged
// official-evaluation directory (whose files import `evaluation.evaluate_utils.*`)
// without restructuring the cache, then scores one prediction/gold pair.
const SCORER_DRIVER = [
  "import sys, os, json, types",
  "base = os.environ['AB_OFFICIAL_DIR']",
  "pkg = types.ModuleType('evaluation'); pkg.__path__ = [base]; sys.modules['evaluation'] = pkg",
  "sub = types.ModuleType('evaluation.evaluate_utils'); sub.__path__ = [os.path.join(base, 'evaluate_utils')]; sys.modules['evaluation.evaluate_utils'] = sub",
  "from evaluation.evaluator import question_scorer",
  "payload = json.load(sys.stdin)",
  "acc, has_ans = question_scorer(payload['prediction'], payload['gold'])",
  "print(json.dumps({'accuracy': float(acc), 'has_answer': float(has_ans)}))",
].join("\n");

function runOfficialScorer(prediction, gold, options = {}) {
  const env = options.env ?? process.env;
  const python = options.python ?? defaultAssistantBenchPython(env);
  const officialDir = options.officialDir ?? defaultAssistantBenchOfficialDir(env);
  const spawn = options.spawn ?? spawnSync;
  const run = spawn(python, ["-c", SCORER_DRIVER], {
    input: JSON.stringify({ prediction, gold }),
    encoding: "utf8",
    timeout: options.timeout ?? 60_000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...env, AB_OFFICIAL_DIR: officialDir },
  });
  if (run.error !== undefined) {
    return { ok: false, error: run.error.message };
  }
  if (run.status !== 0) {
    return { ok: false, error: `official scorer exited ${run.status}: ${String(run.stderr ?? "").trim().slice(-500)}` };
  }
  const line = String(run.stdout ?? "").trim().split("\n").filter(Boolean).at(-1);
  try {
    const parsed = JSON.parse(line);
    if (typeof parsed?.accuracy !== "number") throw new Error("scorer returned no accuracy");
    return { ok: true, accuracy: parsed.accuracy, hasAnswer: parsed.has_answer };
  } catch (error) {
    return { ok: false, error: `could not parse official scorer output: ${error instanceof Error ? error.message : String(error)}` };
  }
}

const FINAL_ANSWER_MARKER = /final\s*answer\s*:/giu;

/**
 * Harness plumbing (not part of the official scorer): if the agent uses a
 * "FINAL ANSWER:" convention, grade the text after the last marker; otherwise
 * grade the whole trimmed answer. Never touches reference material.
 */
export function extractAssistantBenchAnswer(text) {
  const value = String(text ?? "");
  let lastIndex = -1;
  let lastLength = 0;
  for (const match of value.matchAll(FINAL_ANSWER_MARKER)) {
    lastIndex = match.index;
    lastLength = match[0].length;
  }
  if (lastIndex < 0) return { answer: value.trim(), extractedVia: "whole-answer" };
  return { answer: value.slice(lastIndex + lastLength).trim(), extractedVia: "final-answer-marker" };
}

function goldAnswer(task) {
  const gold = task?.oracle?.goldAnswer ?? task?.oracle?.answer;
  return typeof gold === "string" && gold.trim().length > 0 ? gold : undefined;
}

/**
 * Deterministic oracle for one AssistantBench record. The gold answer is read
 * only from the operator-side oracle block and never echoed: evidence carries a
 * sha256 of the reference, the continuous official accuracy, and the model
 * answer preview — never the gold text.
 *
 * Returns undefined for non-AssistantBench tasks so it can sit in the
 * batch-drive oracle chain like the other family evaluators.
 */
export function evaluateAssistantBenchAnswer(task, rawAnswer, options = {}) {
  if (!isAssistantBenchTask(task)) return undefined;
  const gold = goldAnswer(task);
  if (gold === undefined) {
    return {
      kind: ASSISTANTBENCH_SCORER_KIND,
      required: true,
      pass: false,
      error: "AssistantBench task record is missing its operator-side oracle.goldAnswer",
    };
  }
  const threshold = Number.isFinite(options.threshold)
    ? options.threshold
    : Number(cleanText(options.env?.TUI_SIM_ASSISTANTBENCH_THRESHOLD ?? process.env.TUI_SIM_ASSISTANTBENCH_THRESHOLD)) || ASSISTANTBENCH_DEFAULT_THRESHOLD;
  const extraction = extractAssistantBenchAnswer(rawAnswer);
  const scored = runOfficialScorer(extraction.answer, gold, options);
  if (!scored.ok) {
    return {
      kind: ASSISTANTBENCH_SCORER_KIND,
      required: true,
      pass: false,
      error: scored.error,
      evidence: { evaluated: false, failClosed: true, referenceValuesRedacted: true },
    };
  }
  const pass = scored.accuracy + 1e-9 >= threshold;
  return {
    kind: ASSISTANTBENCH_SCORER_KIND,
    required: true,
    pass,
    evidence: {
      referenceValuesRedacted: true,
      referenceSha256: sha256Hex(gold),
      accuracy: scored.accuracy,
      hasAnswer: scored.hasAnswer,
      threshold,
      extractedVia: extraction.extractedVia,
      answerPresent: extraction.answer.length > 0,
      answerPreview: extraction.answer.slice(0, 300),
      scorer: ASSISTANTBENCH_SCORER_SOURCE,
    },
    source: `AssistantBench official question_scorer for ${String(task?.id ?? "unknown")}`,
  };
}

// Manual smoke: node assistantbench-evaluator.mjs '<prediction>' '<gold>'
const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === resolve(new URL(import.meta.url).pathname)) {
  const [prediction, gold] = process.argv.slice(2);
  if (prediction === undefined || gold === undefined) {
    console.error("usage: node assistantbench-evaluator.mjs <prediction> <gold>");
    process.exit(2);
  }
  const task = { id: "assistantbench-cli", family: ASSISTANTBENCH_FAMILY, oracle: { goldAnswer: gold } };
  const result = evaluateAssistantBenchAnswer(task, prediction);
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result?.pass === true ? 0 : 1;
}
