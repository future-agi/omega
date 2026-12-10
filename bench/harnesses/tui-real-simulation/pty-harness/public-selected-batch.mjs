import { materialTaskFingerprint } from "./corpus-task-fingerprint.mjs";
import { assertPublicArtifactSafe } from "./public-result.mjs";

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function definedEntries(entries) {
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

function stringValue(value) {
  return typeof value === "string" ? value : undefined;
}

function stringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? [...value]
    : undefined;
}

function booleanValue(value) {
  return typeof value === "boolean" ? value : undefined;
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function identifier(value) {
  return stringValue(value) ?? finiteNumber(value);
}

function publicSource(source) {
  if (!record(source)) return undefined;
  const output = definedEntries([
    ["dataset", stringValue(source.dataset)],
    ["revision", stringValue(source.revision)],
    ["split", stringValue(source.split)],
    ["sourceTaskId", identifier(source.sourceTaskId ?? source.source_task_id)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

function publicWebArena(webarena) {
  if (!record(webarena)) return undefined;
  const source = record(webarena.sourceTask) ? webarena.sourceTask : webarena;
  const sourceTask = definedEntries([
    ["task_id", identifier(source.task_id ?? source.taskId)],
    ["sites", stringArray(source.sites)],
    ["require_login", booleanValue(source.require_login)],
    ["require_reset", booleanValue(source.require_reset)],
    ["intent_template_id", identifier(source.intent_template_id ?? source.intentTemplateId)],
  ]);
  return Object.keys(sourceTask).length > 0 ? { sourceTask } : undefined;
}

function publicSWEbench(swebench) {
  if (!record(swebench)) return undefined;
  const output = definedEntries([
    ["instanceId", stringValue(swebench.instanceId ?? swebench.instance_id)],
    ["repo", stringValue(swebench.repo)],
    ["baseCommit", stringValue(swebench.baseCommit ?? swebench.base_commit)],
    ["environmentSetupCommit", stringValue(swebench.environmentSetupCommit ?? swebench.environment_setup_commit)],
    ["version", stringValue(swebench.version)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

function publicTau2(tau2) {
  if (!record(tau2)) return undefined;
  const output = definedEntries([
    ["sourceCommit", stringValue(tau2.sourceCommit)],
    ["runtime", stringValue(tau2.runtime)],
  ]);
  return Object.keys(output).length > 0 ? output : undefined;
}

/**
 * Project a private benchmark task onto the evidence-safe schema. This is an
 * allowlist: evaluator structures such as eval/evaluator/oracle, expected
 * answers, and benchmark test patches never cross the public boundary.
 */
export function publicSelectedTask(task) {
  if (!record(task)) throw new TypeError("selected benchmark task must be a JSON object");
  const source = publicSource(task.source);
  const webarena = publicWebArena(task.webarena);
  const swebench = publicSWEbench(task.swebench);
  const tau2 = publicTau2(task.tau2);
  const output = definedEntries([
    ["id", identifier(task.id)],
    ["category", stringValue(task.category)],
    ["family", stringValue(task.family)],
    ["benchlmKey", stringValue(task.benchlmKey)],
    ["runtime", stringValue(task.runtime)],
    ["timeout", finiteNumber(task.timeout)],
    ["sites", stringArray(task.sites)],
    ["require_login", booleanValue(task.require_login)],
    ["require_reset", booleanValue(task.require_reset)],
    ["source", source],
    ["webarena", webarena],
    ["swebench", swebench],
    ["tau2", tau2],
    ["fingerprints", { materialTaskSha256: materialTaskFingerprint(task) }],
  ]);
  return assertPublicArtifactSafe(output, { kind: "selected-task" });
}

export function publicSelectedBatch(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new TypeError("selected benchmark spec must be a non-empty JSON array");
  }
  return tasks.map(publicSelectedTask);
}
