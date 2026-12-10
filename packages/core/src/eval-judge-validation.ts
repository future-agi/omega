// Shared validation of eval judge specs, used by eval suites (evals.ts) and simulations
// (simulation.ts) so a bad judge kind fails at parse time, before any model call. Internal module.
import type { EvalJudgeKind } from "./evals.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue } from "./types.js";

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throws when `value` is not an array of eval judge specs with supported kinds (eval suites and simulations). */
export function validateEvalJudges(value: unknown, path: string): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${path} must be an array.`);
  }
  value.forEach((judge, index) => {
    if (!isObject(judge)) {
      throw new Error(`${path}[${index}] must be an object.`);
    }
    if (!isEvalJudgeKind(judge.kind)) {
      throw new Error(`${path}[${index}].kind is not a supported eval judge.`);
    }
    if (judge.kind === "tool.sequence" && isObject(judge.params)) {
      toolSequenceMode(judge.params.mode, `${path}[${index}].params.mode`);
    }
    if (ownField(judge, "kind") === "tool.trajectory") {
      toolTrajectoryParams(ownField(judge, "params"), `${path}[${index}].params`);
    }
    if (ownField(judge, "kind") === "model.judge" || ownField(judge, "kind") === "model-judge") {
      validateModelJudgeParams(ownField(judge, "params"), `${path}[${index}].params`);
    }
  });
}

function validateModelJudgeParams(value: unknown, path: string): void {
  if (!isObject(value)) {
    throw new Error(`${path} must be an object with a non-empty rubric, criteria, or prompt string.`);
  }
  const rubric = ownField(value, "rubric") ?? ownField(value, "criteria") ?? ownField(value, "prompt");
  if (typeof rubric !== "string" || rubric.trim().length === 0) {
    throw new Error(`${path} requires a non-empty rubric, criteria, or prompt string.`);
  }
  const provider = ownField(value, "provider");
  if (provider !== undefined && (typeof provider !== "string" || provider.trim().length === 0)) {
    throw new Error(`${path}.provider must be a non-empty string.`);
  }
  const model = ownField(value, "model");
  if (model !== undefined && (typeof model !== "string" || model.trim().length === 0)) {
    throw new Error(`${path}.model must be a non-empty string.`);
  }
  const temperature = ownField(value, "temperature");
  if (temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new Error(`${path}.temperature must be a finite number between 0 and 2.`);
  }
}

const TOOL_SEQUENCE_MODES = ["exact", "prefix", "subsequence"] as const;
export type ToolSequenceMode = (typeof TOOL_SEQUENCE_MODES)[number];

/**
 * `tool.sequence` mode: absent means `subsequence`; anything else must be one of the three modes.
 * An unknown or mis-cased mode used to be scored as `subsequence`, which silently turned a strict
 * `"Exact"` gate into a lenient one and an `"unordered"` gate into an ordered one.
 */
export function toolSequenceMode(value: JsonValue | undefined, path: string): ToolSequenceMode {
  if (value === undefined) {
    return "subsequence";
  }
  if (typeof value === "string" && (TOOL_SEQUENCE_MODES as readonly string[]).includes(value)) {
    return value as ToolSequenceMode;
  }
  throw new Error(`${path} must be one of ${TOOL_SEQUENCE_MODES.join(", ")}; got ${JSON.stringify(value)}.`);
}

export type ToolTrajectoryMode = "EXACT" | "IN_ORDER" | "ANY_ORDER";
export interface ToolTrajectoryCall {
  readonly name: string;
  readonly args?: JsonObject;
  readonly argsMatch?: "exact" | "subset";
}

/** Shared by parsing and direct scoring; diagnostics carry paths, never supplied argument values. */
export function toolTrajectoryParams(value: unknown, path: string): { calls: ToolTrajectoryCall[]; mode: ToolTrajectoryMode } {
  if (!isObject(value)) throw new Error(`${path} must be an object.`);
  const declaredMode = ownField(value, "mode");
  const mode = declaredMode === undefined ? "EXACT" : declaredMode;
  if (mode !== "EXACT" && mode !== "IN_ORDER" && mode !== "ANY_ORDER") {
    throw new Error(`${path}.mode must be one of EXACT, IN_ORDER, ANY_ORDER.`);
  }
  const calls = ownField(value, "calls");
  if (!Array.isArray(calls)) throw new Error(`${path}.calls must be an array.`);
  const length = ownField(calls, "length");
  if (length === undefined) throw new Error(`${path}.calls must have a length.`);
  const expected: ToolTrajectoryCall[] = [];
  for (let index = 0; index < length; index += 1) {
    const call = ownField(calls, index);
    const at = `${path}.calls[${index}]`;
    if (!isObject(call)) throw new Error(`${at} must be an object.`);
    const name = ownField(call, "name");
    const args = ownField(call, "args");
    const argsMatch = ownField(call, "argsMatch");
    if (typeof name !== "string" || name.trim().length === 0) throw new Error(`${at}.name must be a non-empty string.`);
    if (args !== undefined && (!isObject(args) || !isTrajectoryJson(args))) {
      throw new Error(`${at}.args must be a JSON object.`);
    }
    if (argsMatch !== undefined && argsMatch !== "exact" && argsMatch !== "subset") {
      throw new Error(`${at}.argsMatch must be exact or subset.`);
    }
    expected.push({ name, ...(args === undefined ? {} : { args }), ...(argsMatch === undefined ? {} : { argsMatch }) });
  }
  return { calls: expected, mode };
}

function isTrajectoryJson(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object" || ancestors.has(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  ancestors.add(value);
  let valid: boolean;
  if (Array.isArray(value)) {
    const length = ownField(value, "length");
    valid = length !== undefined;
    for (let index = 0; index < (length ?? 0); index += 1) {
      if (!isTrajectoryJson(ownField(value, index), ancestors)) { valid = false; break; }
    }
  } else {
    valid = Object.keys(value).every((key) => isTrajectoryJson(ownField(value, key), ancestors));
  }
  ancestors.delete(value);
  return valid;
}

function isEvalJudgeKind(value: unknown): value is EvalJudgeKind {
  return (
    value === "output.contains" ||
    value === "output.exact" ||
    value === "output.regex" ||
    value === "tool.called" ||
    value === "tool.not_called" ||
    value === "tool.sequence" ||
    value === "tool.trajectory" ||
    value === "tool.success_rate" ||
    value === "tool.use_correctness" ||
    value === "model.route" ||
    value === "model.judge" ||
    value === "model-judge" ||
    value === "trace.includes" ||
    value === "trace.excludes" ||
    value === "trace.max_turns"
  );
}
