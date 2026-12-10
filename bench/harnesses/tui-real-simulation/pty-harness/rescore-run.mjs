import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { outcome } from "./outcome.mjs";
import { evaluateCapabilityEvidence } from "./capability-evidence.mjs";
import { resolveExactFinalAnswer } from "./exact-final-answer.mjs";
import {
  evaluateWebArenaOfficialTask,
  webArenaOfficialEvaluatorSupport,
} from "./webarena-official-evaluator.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const runDir = process.argv[2] ? resolve(process.argv[2]) : undefined;

if (runDir === undefined || process.argv.includes("--help") || process.argv.includes("-h")) {
  console.error("usage: node rescore-run.mjs <runDir>");
  process.exit(2);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function safeId(id) {
  return String(id ?? "task").replace(/[^\w.-]+/g, "_").slice(0, 80);
}

function batchSummary(results) {
  const reasons = {};
  let uiOk = 0;
  let taskOk = 0;
  for (const result of results ?? []) {
    if (result.summary?.uiOk === true) uiOk++;
    if (result.summary?.taskOk === true) taskOk++;
    const reason = result.summary?.reason ?? "unknown";
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  return {
    total: Array.isArray(results) ? results.length : 0,
    uiOk,
    taskOk,
    reasons,
  };
}

function diagnose(out, task) {
  const run = spawnSync("node", [
    resolve(here, "diagnose.mjs"),
    `${out}.txt`,
    task?.gold ?? "-",
    task?.want ?? "-",
  ], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    throw new Error(run.error?.message ?? `diagnose exited ${run.status}: ${(run.stderr || run.stdout || "").slice(-1000)}`);
  }
  return JSON.parse(run.stdout || "{}");
}

function timeline(out) {
  const path = `${out}.timeline.json`;
  const run = spawnSync("node", [resolve(here, "timeline.mjs"), `${out}.txt`, path], {
    cwd: here,
    encoding: "utf8",
  });
  if (run.status !== 0 || run.error !== undefined) {
    throw new Error(run.error?.message ?? `timeline exited ${run.status}: ${(run.stderr || run.stdout || "").slice(-1000)}`);
  }
  return { path, value: JSON.parse(run.stdout || "{}") };
}

function finalAssistantOutput(value) {
  const events = Array.isArray(value?.events) ? value.events : [];
  const assistant = events.filter((event) =>
    event?.kind === "assistant_output" &&
    typeof event.text === "string" &&
    event.text.trim().length > 0
  );
  if (assistant.length === 0) return "";
  const finalTurn = Math.max(...assistant.map((event) => Number(event.turn) || 0));
  return String(assistant.filter((event) => (Number(event.turn) || 0) === finalTurn).at(-1)?.text ?? "").trim();
}

// Answer-only official evaluations that can be re-scored without the
// (long-destroyed) site lease: classic string_match and the WebArena-Verified
// AgentResponseEvaluator. program_html needs live container state and keeps
// its recorded score.
function answerOnlyEvalTypes(support) {
  if (!support.supported || support.evalTypes?.length !== 1) return false;
  return support.evalTypes[0] === "string_match" || support.evalTypes[0] === "AgentResponseEvaluator";
}

function rescoreAnswerOracle(task, answer, existingOracle) {
  if (task?.family !== "webarena") return existingOracle;
  const support = webArenaOfficialEvaluatorSupport(task);
  if (!answerOnlyEvalTypes(support)) return existingOracle;
  return evaluateWebArenaOfficialTask({ task, answer });
}

// batch-drive names each task's private directory `task-<specIndex+1>-<nonce>`
// and its isolation receipt records the workspace root plus harness-owned
// session id, which locate the chat-session store for exact-answer recovery.
function taskIsolationReceipt(resultIndex) {
  const privateRoot = resolve(runDir, ".private");
  let names;
  try {
    names = readdirSync(privateRoot);
  } catch {
    return undefined;
  }
  const prefix = `task-${resultIndex + 1}-`;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const receiptPath = resolve(privateRoot, name, "capture", "session.raw.isolation.json");
    if (!existsSync(receiptPath)) continue;
    try {
      return readJson(receiptPath);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function rescoreResults(results, tasksById, privateTasksById) {
  return (results ?? []).map((result, resultIndex) => {
    const fallbackOut = result?.id !== undefined ? resolve(runDir, `${safeId(result.id)}.raw`) : undefined;
    const out = typeof result?.verdict?.out === "string" ? result.verdict.out : fallbackOut;
    if (typeof out !== "string" || !existsSync(`${out}.txt`)) return result;
    const taskBase = tasksById.get(String(result.id)) ?? result;
    const diag = diagnose(out, taskBase);
    const timelineResult = timeline(out);
    const privateTask = privateTasksById.get(String(result.id)) ?? taskBase;
    const receipt = taskIsolationReceipt(resultIndex);
    const finalAnswer = resolveExactFinalAnswer({
      workspace: receipt?.workspaceRoot,
      sessionId: receipt?.sessionId,
      renderedAnswer: finalAssistantOutput(timelineResult.value),
    });
    const oracle = rescoreAnswerOracle(privateTask, finalAnswer.answer, result.oracle);
    const task = oracle !== undefined ? { ...taskBase, oracle } : taskBase;
    const verdict = {
      ...(result.verdict ?? {}),
      out,
    };
    // Recompute the capability gate from the re-parsed timeline. Omitting it
    // here would let a rescore quietly promote an evidence-less attempt back to
    // a pass — the gate must survive every path that produces a summary.
    const capabilityEvidence = evaluateCapabilityEvidence(task, timelineResult.value);
    return {
      ...result,
      verdict,
      diag,
      ...(oracle !== undefined ? { oracle } : {}),
      capabilityEvidence,
      ...(finalAnswer.answer.length > 0 ? { answer: finalAnswer.answer, answerEvidence: finalAnswer } : {}),
      summary: outcome(verdict, diag, task, undefined, undefined, undefined, capabilityEvidence),
      timeline: {
        path: timelineResult.path,
        summary: timelineResult.value.summary,
      },
    };
  });
}

const selectedPath = resolve(runDir, "selected-batch.json");
const resultPath = resolve(runDir, "result.json");
const cyclePath = resolve(runDir, "cycle.json");
const selected = existsSync(selectedPath) ? readJson(selectedPath) : [];
const privateSelectedPath = resolve(runDir, ".private", "selected-batch.json");
const privateSelected = existsSync(privateSelectedPath) ? readJson(privateSelectedPath) : selected;
const tasksById = new Map((Array.isArray(selected) ? selected : []).map((task) => [String(task.id), task]));
const privateTasksById = new Map((Array.isArray(privateSelected) ? privateSelected : []).map((task) => [String(task.id), task]));

if (!existsSync(resultPath)) {
  throw new Error(`missing result.json in ${runDir}`);
}

const resultArtifact = readJson(resultPath);
resultArtifact.results = rescoreResults(resultArtifact.results, tasksById, privateTasksById);
resultArtifact.rescore = {
  at: new Date().toISOString(),
  diagnostics: "diagnose.mjs",
  timeline: "timeline.mjs",
  oracleScope: "official-webarena-string-match",
};
writeJson(resultPath, resultArtifact);

let cycleUpdated = false;
if (existsSync(cyclePath)) {
  const cycle = readJson(cyclePath);
  if (Array.isArray(cycle.batch?.results)) {
    cycle.batch = {
      ...cycle.batch,
      results: rescoreResults(cycle.batch.results, tasksById, privateTasksById),
    };
    cycle.summary = batchSummary(cycle.batch.results);
    writeJson(cyclePath, cycle);
    cycleUpdated = true;
  }
}

const output = {
  runDir,
  resultPath,
  cyclePath: cycleUpdated ? cyclePath : null,
  summary: batchSummary(resultArtifact.results),
};
console.log(JSON.stringify(output, null, 2));
