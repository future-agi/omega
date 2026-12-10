// Diverse agentic bundle corpus builder: AppWorld + Spider 2 (spider2-lite) +
// AssistantBench, all with deterministic checkers. Each record is tagged
// family "appworld" | "spider2" | "assistantbench", id "<subbench>-<sourceId>",
// and carries an honest runnable classification.
//
// Grading (no LLM judge anywhere):
//   - appworld      -> official world.evaluate() state check (appworld-environment.mjs)
//   - spider2       -> official execution-match on gold result set (spider2-evaluator.mjs)
//   - assistantbench-> official question_scorer deterministic answer match (assistantbench-evaluator.mjs)
//
// Feasibility-first classification (runnable flag on each record):
//   - spider2 local###  -> runnable:true  (local SQLite + gold results shipped)
//   - spider2 bq*/sf_*   -> runnable:false (BigQuery/Snowflake creds required)
//   - assistantbench     -> runnable:true  (deterministic scorer; live-web answer drift caveat)
//   - appworld           -> runnable:false (no interactive code-exec interface + stripped gold solution)
//
// All gold material lives ONLY in the operator-side `oracle` block (never in the
// model-visible turn text) and is projected redacted at grade time.
//
// One concern: normalize the three sub-benches into corpus records. Runtime
// grading lives in the sibling *-evaluator/*-environment modules; wiring is in
// INTEGRATION-diverse-agentic.md.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

import {
  APPWORLD_FAMILY,
  APPWORLD_STATE_CHECK_KIND,
  APPWORLD_UNMET_REQUIREMENT,
  readAppWorldTaskMaterial,
} from "./appworld-environment.mjs";
import {
  ASSISTANTBENCH_FAMILY,
  ASSISTANTBENCH_SCORER_KIND,
} from "./assistantbench-evaluator.mjs";
import {
  SPIDER2_EXEC_MATCH_KIND,
  SPIDER2_FAMILY,
  spider2InstanceKind,
} from "./spider2-evaluator.mjs";
import { TUI_SIM_REPOSITORY_ROOT } from "./runtime-paths.mjs";

export const DIVERSE_AGENTIC_FAMILIES = Object.freeze([APPWORLD_FAMILY, SPIDER2_FAMILY, ASSISTANTBENCH_FAMILY]);
const APPWORLD_RUNTIME = "appworld-task-runtime/v1";
const SPIDER2_RUNTIME = "spider2-lite-task-runtime/v1";
const ASSISTANTBENCH_RUNTIME = "assistantbench-task-runtime/v1";

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function defaultCacheRoot(env) {
  return resolve(cleanText(env.TUI_SIM_CORPUS_CACHE) ?? resolve(homedir(), ".cache", "omega", "tui-real-simulation"));
}

function readJsonl(path) {
  return readFileSync(path, "utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}

// ---------------------------------------------------------------- spider2 ----

function spider2Prompt(question, db, externalKnowledge) {
  return [
    "You are answering a Spider 2.0 (spider2-lite) text-to-SQL task.",
    `Target database: ${db}.`,
    externalKnowledge !== undefined
      ? `Relevant external knowledge document: ${externalKnowledge} (in the task's resource/documents).`
      : undefined,
    "",
    question,
    "",
    "Return exactly one SQL query that answers the question, inside a single ```sql fenced code block. Do not include prose outside the code block.",
  ].filter((line) => line !== undefined).join("\n");
}

export function buildSpider2Tasks(options = {}) {
  const env = options.env ?? process.env;
  const root = resolve(options.spider2Root
    ?? cleanText(env.TUI_SIM_SPIDER2_ROOT)
    ?? resolve(TUI_SIM_REPOSITORY_ROOT, "research", "repos", "spider2", "spider2-lite"));
  const litePath = resolve(root, "spider2-lite.jsonl");
  const goldEvalPath = resolve(root, "evaluation_suite", "gold", "spider2lite_eval.jsonl");
  if (!existsSync(litePath) || !existsSync(goldEvalPath)) return [];

  const lite = new Map(readJsonl(litePath).map((row) => [String(row.instance_id), row]));
  const goldEval = readJsonl(goldEvalPath);
  const records = [];
  for (const gold of goldEval.sort((a, b) => compareText(String(a.instance_id), String(b.instance_id)))) {
    const instanceId = String(gold.instance_id);
    const meta = lite.get(instanceId);
    if (meta === undefined) continue; // gold with no published question is not gradeable here
    const db = cleanText(meta.db);
    const question = cleanText(meta.question);
    if (db === undefined || question === undefined) continue;
    const kind = spider2InstanceKind(instanceId);
    const isLocal = kind === "local-sqlite";
    const runnable = isLocal
      && existsSync(resolve(root, "resource", "databases", "spider2-localdb", `${db}.sqlite`));
    const prompt = spider2Prompt(question, db, cleanText(meta.external_knowledge));
    records.push({
      id: `spider2-${instanceId}`,
      family: SPIDER2_FAMILY,
      benchlmKey: "spider2",
      category: "coding",
      longRunning: true,
      runtime: SPIDER2_RUNTIME,
      timeout: 180_000,
      turns: [prompt],
      sourcePrompt: prompt,
      classification: {
        runnable,
        reason: runnable
          ? null
          : (isLocal
            ? `local SQLite database ${db}.sqlite is not present in the checkout`
            : `spider2 instance targets ${kind}; deterministic local grading requires cloud credentials (BigQuery/Snowflake)`),
      },
      evaluator: {
        kind: SPIDER2_EXEC_MATCH_KIND,
        instanceId,
        engine: kind,
      },
      // Operator-side grading material — redacted at public projection.
      oracle: {
        instanceId,
        db,
        conditionCols: Array.isArray(gold.condition_cols) ? gold.condition_cols : null,
        ignoreOrder: gold.ignore_order === true,
      },
      spider2: { instanceId, db, engine: kind, externalKnowledge: cleanText(meta.external_knowledge) ?? null },
      source: {
        dataset: "xlang-ai/Spider2",
        suite: "spider2-lite",
        sourceTaskId: instanceId,
      },
    });
  }
  return records;
}

// ----------------------------------------------------------- assistantbench --

function assistantBenchPrompt(question) {
  return [
    "You are answering an AssistantBench real-web research question.",
    "Find the answer by browsing the live web, then give ONLY the final answer (a short string, a number, a newline-separated list, or a JSON object) with no explanation.",
    "",
    question,
  ].join("\n");
}

export function buildAssistantBenchTasks(options = {}) {
  const env = options.env ?? process.env;
  const dir = resolve(options.assistantbenchDir
    ?? cleanText(env.TUI_SIM_ASSISTANTBENCH_DIR)
    ?? resolve(defaultCacheRoot(env), "assistantbench"));
  const rowsPath = resolve(dir, "validation-rows.json");
  if (!existsSync(rowsPath)) return [];
  const rows = JSON.parse(readFileSync(rowsPath, "utf8"));
  if (!Array.isArray(rows)) throw new Error("AssistantBench validation-rows.json must be an array");
  const records = [];
  for (const row of [...rows].sort((a, b) => compareText(String(a.id), String(b.id)))) {
    const id = cleanText(row.id);
    const question = cleanText(row.task);
    const gold = cleanText(row.answer);
    if (id === undefined || question === undefined) continue;
    // Validation split ships public gold answers; a row without one is not gradeable.
    if (gold === undefined) continue;
    const prompt = assistantBenchPrompt(question);
    records.push({
      id: `assistantbench-${id.slice(0, 16)}`,
      family: ASSISTANTBENCH_FAMILY,
      benchlmKey: "assistantBench",
      category: "research",
      longRunning: true,
      runtime: ASSISTANTBENCH_RUNTIME,
      timeout: 230_000,
      turns: [prompt],
      sourcePrompt: prompt,
      classification: {
        runnable: true,
        reason: null,
        caveat: "answers depend on live-web state; grading is fully local and deterministic",
      },
      evaluator: { kind: ASSISTANTBENCH_SCORER_KIND, split: cleanText(row.set) ?? "validation" },
      // Operator-side gold — redacted at public projection.
      oracle: { goldAnswer: gold, referenceSha256: sha256Hex(gold) },
      assistantbench: {
        sourceId: id,
        split: cleanText(row.set) ?? "validation",
        difficulty: cleanText(row.difficulty) ?? null,
      },
      source: {
        dataset: "AssistantBench/AssistantBench",
        split: "validation",
        sourceTaskId: id,
      },
    });
  }
  return records;
}

// --------------------------------------------------------------- appworld ----

export function buildAppWorldTasks(options = {}) {
  const env = options.env ?? process.env;
  const root = resolve(options.appworldRoot
    ?? cleanText(env.TUI_SIM_APPWORLD_ROOT)
    ?? resolve(defaultCacheRoot(env), "appworld"));
  const split = cleanText(options.appworldSplit) ?? "dev";
  const splitPath = resolve(root, "data", "datasets", `${split}.txt`);
  const tasksDir = resolve(root, "data", "tasks");
  if (!existsSync(splitPath) || !existsSync(tasksDir)) return [];
  const taskIds = readFileSync(splitPath, "utf8").split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const records = [];
  for (const taskId of [...taskIds].sort(compareText)) {
    const taskDir = resolve(tasksDir, taskId);
    if (!existsSync(taskDir)) continue;
    let material;
    try {
      material = readAppWorldTaskMaterial(taskDir);
    } catch {
      continue;
    }
    records.push({
      id: `appworld-${material.taskId}`,
      family: APPWORLD_FAMILY,
      benchlmKey: "appWorld",
      category: "tool-call",
      longRunning: true,
      runtime: APPWORLD_RUNTIME,
      timeout: 230_000,
      turns: [material.instruction],
      sourcePrompt: material.instruction,
      classification: { runnable: false, reason: APPWORLD_UNMET_REQUIREMENT },
      evaluator: { kind: APPWORLD_STATE_CHECK_KIND, taskId: material.taskId, specsSha256: material.specsSha256 },
      // Grading material (ground_truth/evaluation.py) stays on disk, keyed by taskId.
      oracle: { taskId: material.taskId, specsSha256: material.specsSha256 },
      appworld: {
        taskId: material.taskId,
        split,
        supervisor: material.supervisor,
        hasGroundTruth: material.hasGroundTruth,
        hasSolution: material.hasSolution,
      },
      source: { dataset: "StonyBrookNLP/appworld", split, sourceTaskId: material.taskId },
    });
  }
  return records;
}

/**
 * Single async build entrypoint. Returns normalized corpus records for all three
 * sub-benches. Missing data roots contribute nothing (feasibility-first) rather
 * than throwing, so a partially-provisioned machine still yields the available
 * families.
 */
export async function buildDiverseAgenticTasks(options = {}) {
  const spider2 = buildSpider2Tasks(options);
  const assistantbench = buildAssistantBenchTasks(options);
  const appworld = buildAppWorldTasks(options);
  const all = [...appworld, ...spider2, ...assistantbench];
  const seen = new Set();
  for (const record of all) {
    if (seen.has(record.id)) throw new Error(`duplicate diverse-agentic record id: ${record.id}`);
    seen.add(record.id);
  }
  return all;
}

export function summarizeDiverseAgenticTasks(records) {
  const summary = {};
  for (const record of records) {
    const family = record.family;
    summary[family] ??= { total: 0, runnable: 0 };
    summary[family].total += 1;
    if (record.classification?.runnable === true) summary[family].runnable += 1;
  }
  return summary;
}

// Manual: node diverse-agentic-corpus.mjs  (prints per-family counts)
const invokedPath = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (invokedPath === resolve(new URL(import.meta.url).pathname)) {
  const records = await buildDiverseAgenticTasks({});
  const summary = summarizeDiverseAgenticTasks(records);
  console.log(JSON.stringify({ total: records.length, byFamily: summary }, null, 2));
}
