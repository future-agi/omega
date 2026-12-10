// Toolathlon corpus builder: turn the locked Toolathlon checkout into normalized
// 10k-corpus records. One concern: read the pinned task material, verify it
// against the source lock, and project it into the corpus record schema shared
// with the other benchmark families. Grading identity is the official per-task
// deterministic state-check (evaluation/main.py); reference answers stay on the
// operator side (groundtruth_workspace) and never enter a record.
import { resolve } from "node:path";
import {
  TOOLATHLON_DATASET,
  TOOLATHLON_FAMILY,
  TOOLATHLON_RUNTIME,
  TOOLATHLON_STATE_CHECK_KIND,
  TOOLATHLON_TASK_ROOT,
  readToolathlonTaskMaterial,
  toolathlonUnmetRequirement,
} from "./toolathlon-environment.mjs";

// Long-horizon tool-use tasks average ~20 tool-calling turns; give a generous
// deterministic wall budget. (Toolathlon has no per-task time field.)
export const TOOLATHLON_DEFAULT_TIMEOUT_MS = 30 * 60_000;

function cleanText(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 ? text : undefined;
}

function requiredString(value, label) {
  if (cleanText(value) === undefined) throw new Error(`${label} must be a non-empty string`);
  return String(value);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Load the locked Toolathlon task material from disk, verifying every task's
 * content hash against the source lock so grading material cannot silently
 * drift. `source` is the toolathlon.lock.json fragment ({ path, records,
 * tasks: { name: { contentSha256, ... } } }).
 */
export function loadToolathlonTasks(root, source) {
  if (!isRecord(source) || !isRecord(source.tasks)) {
    throw new Error("Toolathlon source lock must carry a tasks map");
  }
  const poolDir = resolve(root, source.path ?? "research/repos/toolathlon", TOOLATHLON_TASK_ROOT);
  const names = Object.keys(source.tasks).sort();
  if (Number.isInteger(source.records) && names.length !== source.records) {
    throw new Error(`Toolathlon lock lists ${names.length} tasks but records=${source.records}`);
  }
  const rows = [];
  for (const name of names) {
    const material = readToolathlonTaskMaterial(resolve(poolDir, name));
    const locked = source.tasks[name];
    const lockedSha = cleanText(isRecord(locked) ? locked.contentSha256 : locked);
    if (lockedSha !== undefined && lockedSha !== material.contentSha256) {
      throw new Error(`Toolathlon task ${name} does not match its locked content hash`);
    }
    rows.push(material);
  }
  return rows;
}

/**
 * Project one Toolathlon task's material into a corpus record. runnable:true is
 * reserved for local-pure tasks (provisionable + gradeable now with zero
 * external infra); every other class carries runnable:false with the precise
 * unmet requirement. feasibilityClass "a" (local-pure + local-docker) is kept
 * separately so the deterministic-in-principle set stays visible.
 */
export function toolathlonTask(material, source) {
  const prompt = requiredString(material.taskText, `Toolathlon ${material.taskName} task.md`).trim();
  const classified = material.classified;
  // The `memory` MCP server holds prior conversational content the USER "told" the agent in earlier
  // turns (e.g. "add the transactions I told you in your memory"). A single-shot benchmark turn has no
  // such prior state and the harness does not inject it, so a task needing it is ungradeable by
  // construction — excluded from the runnable set regardless of its otherwise-local-pure classification.
  const needsPreseededMemory =
    Array.isArray(material.neededMcpServers) && material.neededMcpServers.includes("memory");
  const runnable = classified.classification === "local-pure" && !needsPreseededMemory;
  const unmetRequirement = needsPreseededMemory
    ? "needs a pre-seeded `memory` MCP server holding prior conversational content that the single-shot harness does not inject"
    : (toolathlonUnmetRequirement(classified) ?? null);
  const commit = cleanText(source?.commit) ?? null;
  return {
    id: `toolathlon-${material.taskName}`,
    family: TOOLATHLON_FAMILY,
    benchlmKey: "toolathlon",
    category: "tool-use",
    longRunning: true,
    runnable,
    runtime: TOOLATHLON_RUNTIME,
    timeout: TOOLATHLON_DEFAULT_TIMEOUT_MS,
    turns: [prompt],
    sourcePrompt: prompt,
    // Material scoring identity: grading-material hash + the official checker
    // module. reference answers are redacted from any public projection.
    evaluator: {
      kind: TOOLATHLON_STATE_CHECK_KIND,
      contentSha256: material.contentSha256,
      checkerModule: `${TOOLATHLON_TASK_ROOT}/${material.taskName}/evaluation/main.py`,
      hasGroundtruth: material.hasGroundtruth,
      referenceValuesRedacted: true,
    },
    toolathlon: {
      taskName: material.taskName,
      dataset: TOOLATHLON_DATASET,
      neededMcpServers: material.neededMcpServers,
      neededLocalTools: material.neededLocalTools,
      classification: classified.classification,
      feasibilityClass: classified.feasibilityClass,
      runnable,
      unmetRequirement,
      saasServers: classified.saasServers,
      liveWebServers: classified.liveWebServers,
      dockerServices: classified.dockerServices,
      hasGroundtruth: material.hasGroundtruth,
      hasPreprocess: material.hasPreprocess,
      contentSha256: material.contentSha256,
    },
    source: {
      dataset: TOOLATHLON_DATASET,
      commit,
      sourceTaskId: material.taskName,
    },
  };
}

export function buildToolathlonTasks(root, source) {
  return loadToolathlonTasks(root, source).map((material) => toolathlonTask(material, source));
}
