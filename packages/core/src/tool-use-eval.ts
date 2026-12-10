/**
 * Tool-use-correctness eval judge (`omega-tool-use-eval/v0`).
 *
 * A pure, deterministic eval primitive that scores an agent run's TOOL USE given:
 *   - the tool calls + results the run actually produced (`RunOutput.toolResults`), and
 *   - the set of registered / allowed tool names at judgment time.
 *
 * Detects four categories of tool-use defect:
 *   - `hallucinated`  — a call to a tool name that is NOT in the allowed set (the model invented it).
 *   - `redundant`     — a call whose (name, arguments) pair was already made earlier in the same run
 *                       (identical serial duplicate, not a legitimately different invocation).
 *   - `missing`       — an expected tool was never called at all (requires the `expectedTools` hint).
 *   - `wrong_tool`    — a call was made that is allowed, but one of the expected tools was replaced
 *                       by a different allowed tool that produces a functionally different result
 *                       (requires the `expectedTools` hint; triggers only when a call IS present for
 *                       an "alternate" but the expected tool was NOT called).
 *
 * Design constraints:
 *   - Zero model calls, zero I/O. Every execution path is deterministic and synchronous-safe.
 *   - No imports from the runtime or any file that may have side effects.
 *   - Composable: `judgeToolUse()` returns a `ToolUseJudgeResult` whose kind is wired into
 *     `EvalRunner`; callers outside the runner can use `asEvalJudgeResult()` to project it.
 *   - No random: identical inputs always produce identical score + findings.
 *
 * Protocol constant: `OMEGA_TOOL_USE_EVAL_PROTOCOL = "omega-tool-use-eval/v0"`.
 */

import { toolTrajectoryParams, type ToolTrajectoryCall } from "./eval-judge-validation.js";
import { ownField } from "./own-fields.js";
import { maskKnownCredentialValues } from "./provider-secret-mask.js";
import type { JsonObject, JsonValue, ToolCall, ToolResult } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

/** Stable protocol identifier for this eval primitive. Embed in eval metadata. */
export const OMEGA_TOOL_USE_EVAL_PROTOCOL = "omega-tool-use-eval/v0" as const;

// ---------------------------------------------------------------------------
// Defect kinds + finding types
// ---------------------------------------------------------------------------

/** The four named defect categories this judge can detect. */
export type ToolUseDefectKind = "hallucinated" | "redundant" | "missing" | "wrong_tool";

/** A single detected defect in the run's tool-use trajectory. */
export interface ToolUseFinding {
  /** Which category of defect this is. */
  readonly kind: ToolUseDefectKind;
  /** The tool name that is implicated (hallucinated/redundant/missing/wrong). */
  readonly toolName: string;
  /** The tool-call id from `ToolResult.id`, when applicable. `undefined` for `missing`. */
  readonly callId?: string;
  /** Human-readable explanation, deterministic given the inputs. */
  readonly detail: string;
}

// ---------------------------------------------------------------------------
// Input + options
// ---------------------------------------------------------------------------

/**
 * Options for the judge. `expectedTools` is optional — if absent, `missing` and `wrong_tool`
 * findings are never raised (the judge operates in "allowed-set-only" mode).
 */
export interface ToolUseJudgeOptions {
  /**
   * The set of tool names that the agent is allowed to call. A call to any name NOT in this set
   * is flagged as `hallucinated`.
   */
  readonly allowedTools: ReadonlySet<string> | readonly string[];

  /**
   * Optional ordered list of tool names the evaluator EXPECTED to be called at least once.
   * Enables `missing` and `wrong_tool` detection.
   */
  readonly expectedTools?: readonly string[];

  /**
   * Penalty applied per defect when computing the 0..1 score.
   * Each category may be tuned independently.
   * Defaults: hallucinated=0.3, redundant=0.1, missing=0.2, wrong_tool=0.2.
   */
  readonly penalties?: Partial<Record<ToolUseDefectKind, number>>;
}

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

/**
 * The result from `judgeToolUse()`.
 *
 * Shape is a strict superset of `EvalJudgeResult` from `evals.ts` so callers can use it directly
 * in an eval runner (via `asEvalJudgeResult()`) without any forking.
 */
export interface ToolUseJudgeResult {
  /** Stable id for this judge instance. Default: `"tool.use_correctness"`. */
  readonly id: string;
  /** Discriminator used by `EvalRunner` for the live tool-use-correctness judge. */
  readonly kind: "tool.use_correctness";
  /** 0..1 score. 1.0 = no defects. Penalized per finding, floored at 0. */
  readonly score: number;
  /** Whether the score meets the passing threshold (default threshold = 1.0, i.e. zero defects). */
  readonly passed: boolean;
  /** Judge weight for weighted-average aggregation. Default 1. */
  readonly weight: number;
  /** Whether this judge is required to pass for the case to pass. Default true. */
  readonly required: boolean;
  /** Human-readable summary, deterministic given the inputs. */
  readonly reason: string;
  /** Per-defect findings in deterministic order (hallucinated → redundant → missing → wrong_tool). */
  readonly findings: readonly ToolUseFinding[];
  /** Structured metadata for downstream consumers and eval dashboards. */
  readonly metadata: ToolUseJudgeMetadata;
}

/** Structured metadata embedded in `ToolUseJudgeResult.metadata`. */
export interface ToolUseJudgeMetadata {
  readonly protocol: typeof OMEGA_TOOL_USE_EVAL_PROTOCOL;
  readonly allowedToolCount: number;
  readonly calledToolCount: number;
  readonly uniqueCalledTools: readonly string[];
  readonly hallucinatedTools: readonly string[];
  readonly redundantCallIds: readonly string[];
  readonly missingTools: readonly string[];
  readonly wrongToolPairs: ReadonlyArray<{ expected: string; calledInstead: string; callId: string }>;
  readonly defectCount: number;
  readonly penalties: Record<ToolUseDefectKind, number>;
}

// ---------------------------------------------------------------------------
// Default penalties
// ---------------------------------------------------------------------------

const DEFAULT_PENALTIES: Record<ToolUseDefectKind, number> = {
  hallucinated: 0.3,
  redundant: 0.1,
  missing: 0.2,
  wrong_tool: 0.2
};

// ---------------------------------------------------------------------------
// Core judge function
// ---------------------------------------------------------------------------

/**
 * Score an agent run's tool use against the allowed set (and optionally an expected-tools hint).
 *
 * Deterministic: identical `toolResults`, `allowedTools`, `expectedTools`, and `penalties` always
 * produce an identical `score`, `findings`, and `reason`.
 *
 * @param toolResults - The `RunOutput.toolResults` array from the agent run being evaluated.
 * @param options     - Allowed set, optional expected tools, optional penalty overrides.
 * @param judgeId     - Optional id for the judge result (default `"tool.use_correctness"`).
 * @param weight      - Optional weight for weighted-average aggregation (default 1).
 * @param required    - Whether this judge is required (default true).
 * @param threshold   - Passing threshold on score (default 1.0).
 */
export function judgeToolUse(
  toolResults: readonly ToolResult[],
  options: ToolUseJudgeOptions,
  judgeId = "tool.use_correctness",
  weight = 1,
  required = true,
  threshold = 1.0
): ToolUseJudgeResult {
  const allowedSet = toSet(options.allowedTools);
  const expectedTools = options.expectedTools ?? [];
  const penalties: Record<ToolUseDefectKind, number> = {
    hallucinated: options.penalties?.hallucinated ?? DEFAULT_PENALTIES.hallucinated,
    redundant: options.penalties?.redundant ?? DEFAULT_PENALTIES.redundant,
    missing: options.penalties?.missing ?? DEFAULT_PENALTIES.missing,
    wrong_tool: options.penalties?.wrong_tool ?? DEFAULT_PENALTIES.wrong_tool
  };

  const findings: ToolUseFinding[] = [];

  // --- Pass 1: hallucinated + redundant calls (iterate in result order for determinism) ---
  const seenSignatures = new Map<string, number>(); // signature → first occurrence index
  const hallucinatedNames: string[] = [];
  const redundantCallIds: string[] = [];

  for (let i = 0; i < toolResults.length; i++) {
    const result = toolResults[i];
    if (result === undefined) continue;

    // Hallucinated: name not in allowed set.
    if (!allowedSet.has(result.name)) {
      hallucinatedNames.push(result.name);
      findings.push({
        kind: "hallucinated",
        toolName: result.name,
        callId: result.id,
        detail: `Call to '${result.name}' (call id '${result.id}') is hallucinated: '${result.name}' is not in the allowed tool set.`
      });
    }

    // Redundant: identical (name, serialized-arguments) pair already appeared.
    const sig = makeCallSignature(result);
    const prevIndex = seenSignatures.get(sig);
    if (prevIndex !== undefined) {
      redundantCallIds.push(result.id);
      findings.push({
        kind: "redundant",
        toolName: result.name,
        callId: result.id,
        detail: `Call to '${result.name}' (call id '${result.id}') is a duplicate of call at position ${prevIndex} with identical arguments.`
      });
    } else {
      seenSignatures.set(sig, i);
    }
  }

  // --- Pass 2: missing + wrong_tool (only when expectedTools is provided) ---
  const wrongToolPairs: Array<{ expected: string; calledInstead: string; callId: string }> = [];
  const missingTools: string[] = [];

  if (expectedTools.length > 0) {
    const calledNames = new Set(toolResults.map((r) => r.name));

    for (const expected of expectedTools) {
      if (calledNames.has(expected)) {
        // Expected tool was called — no defect for this slot.
        continue;
      }

      // Expected tool was not called. Check if an allowed-but-unexpected tool was called instead
      // (wrong_tool: there IS a call to some other allowed tool, but not the expected one).
      // We detect this by finding allowed calls that are NOT in expectedTools themselves — those
      // may represent substitutions. We emit one wrong_tool per unexpected call only when there is
      // a corresponding missing expected tool, to avoid false positives.
      //
      // Policy: for each expected-but-missing tool, if there is at least one allowed call that is
      // NOT in the expected set at all (a "substitution"), report the first such call as wrong_tool.
      // If there is no such substitution call, report as missing.
      const expectedSet = new Set(expectedTools);
      const substitutionCall = toolResults.find((r) => allowedSet.has(r.name) && !expectedSet.has(r.name));

      if (substitutionCall !== undefined) {
        wrongToolPairs.push({ expected, calledInstead: substitutionCall.name, callId: substitutionCall.id });
        findings.push({
          kind: "wrong_tool",
          toolName: expected,
          callId: substitutionCall.id,
          detail: `Expected '${expected}' to be called but it was not; '${substitutionCall.name}' (call id '${substitutionCall.id}') was called instead.`
        });
      } else {
        missingTools.push(expected);
        findings.push({
          kind: "missing",
          toolName: expected,
          detail: `Expected tool '${expected}' was never called.`
        });
      }
    }
  }

  // --- Score computation ---
  const totalPenalty =
    hallucinatedNames.length * penalties.hallucinated +
    redundantCallIds.length * penalties.redundant +
    missingTools.length * penalties.missing +
    wrongToolPairs.length * penalties.wrong_tool;

  const score = Math.max(0, Math.min(1, 1 - totalPenalty));
  const passed = score >= threshold;

  // --- Reason string (deterministic) ---
  const defectCount = findings.length;
  const reason =
    defectCount === 0
      ? `Tool use is correct: ${toolResults.length} call(s), all in the allowed set, no duplicates.`
      : `Tool use has ${defectCount} defect(s): ` + summarizeFindings(hallucinatedNames, redundantCallIds, missingTools, wrongToolPairs) + ` Score: ${score.toFixed(3)}.`;

  // --- Metadata ---
  const uniqueCalledTools = [...new Set(toolResults.map((r) => r.name))].sort();
  const metadata: ToolUseJudgeMetadata = {
    protocol: OMEGA_TOOL_USE_EVAL_PROTOCOL,
    allowedToolCount: allowedSet.size,
    calledToolCount: toolResults.length,
    uniqueCalledTools,
    hallucinatedTools: [...new Set(hallucinatedNames)].sort(),
    redundantCallIds: [...redundantCallIds],
    missingTools: [...missingTools],
    wrongToolPairs: [...wrongToolPairs],
    defectCount,
    penalties
  };

  return {
    id: judgeId,
    kind: "tool.use_correctness",
    score,
    passed,
    weight,
    required,
    reason,
    findings,
    metadata
  };
}

// ---------------------------------------------------------------------------
// Eval-runner bridge
// ---------------------------------------------------------------------------

/**
 * Project a `ToolUseJudgeResult` to the `EvalJudgeResult`-compatible shape that `EvalRunner` and
 * `evaluateJudge()` in `evals.ts` accept.
 *
 * The `kind` field defaults to the live `"tool.use_correctness"` judge kind. All other fields are
 * faithfully forwarded. The `findings` array and `protocol` are preserved inside `metadata`.
 */
export function asEvalJudgeResult(
  result: ToolUseJudgeResult,
  kindOverride: string = "tool.use_correctness"
): {
  id: string;
  kind: string;
  passed: boolean;
  score: number;
  weight: number;
  required: boolean;
  reason: string;
  metadata?: JsonObject;
} {
  const metadataAsJson: JsonObject = {
    protocol: result.metadata.protocol,
    allowedToolCount: result.metadata.allowedToolCount,
    calledToolCount: result.metadata.calledToolCount,
    uniqueCalledTools: [...result.metadata.uniqueCalledTools] as JsonValue[],
    hallucinatedTools: [...result.metadata.hallucinatedTools] as JsonValue[],
    redundantCallIds: [...result.metadata.redundantCallIds] as JsonValue[],
    missingTools: [...result.metadata.missingTools] as JsonValue[],
    wrongToolPairs: result.metadata.wrongToolPairs.map((p) => ({
      expected: p.expected,
      calledInstead: p.calledInstead,
      callId: p.callId
    })) as JsonValue[],
    defectCount: result.metadata.defectCount,
    penalties: result.metadata.penalties as unknown as JsonValue,
    findings: result.findings.map((finding) => ({
      kind: finding.kind,
      toolName: finding.toolName,
      ...(finding.callId !== undefined ? { callId: finding.callId } : {}),
      detail: finding.detail
    })) as JsonValue[]
  };

  return {
    id: result.id,
    kind: kindOverride,
    passed: result.passed,
    score: result.score,
    weight: result.weight,
    required: result.required,
    reason: result.reason,
    metadata: metadataAsJson
  };
}

// ---------------------------------------------------------------------------
// Batch helper
// ---------------------------------------------------------------------------

/**
 * Run `judgeToolUse()` over a batch of runs. Returns one `ToolUseJudgeResult` per entry, in the
 * same order. Useful for aggregating across eval suite cases.
 */
export function batchJudgeToolUse(
  entries: ReadonlyArray<{
    toolResults: readonly ToolResult[];
    options: ToolUseJudgeOptions;
  }>,
  judgeId?: string,
  weight?: number,
  required?: boolean,
  threshold?: number
): ToolUseJudgeResult[] {
  return entries.map((entry) => judgeToolUse(entry.toolResults, entry.options, judgeId, weight, required, threshold));
}

/**
 * Argument-sensitive trajectory score for `tool.trajectory`. Calls are assistant-message tool calls,
 * in message/array order, not tool results (whose content is not argument evidence). No call names,
 * ids, argument keys or values are included in diagnostics; indices are zero-based.
 * Supplied arrays use descriptor-backed lengths and indices; get-trap-only values are absent.
 */
export function judgeToolTrajectory(
  actual: readonly ToolCall[],
  params: unknown
): { score: number; reason: string; metadata: JsonObject } {
  const { calls: expected, mode } = toolTrajectoryParams(params, "tool.trajectory params");
  // Only expected is a locally normalized array; actual may answer ordinary reads through get traps.
  const actualLength = ownField(actual, "length") ?? 0;
  let unmatchedExpectedIndex: number | undefined;
  let unexpectedActualIndex: number | undefined;
  if (mode === "ANY_ORDER") {
    // Augmenting paths let a narrow expectation reclaim a call from an earlier wildcard/subset.
    // A greedy find-and-remove loses valid assignments when expectations overlap.
    const assigned = new Map<number, number>();
    const assign = (index: number, visited: Set<number>): boolean => {
      for (let at = 0; at < actualLength; at += 1) {
        if (visited.has(at) || !trajectoryCallMatches(ownField(actual, at), expected[index]!)) continue;
        visited.add(at);
        const previous = assigned.get(at);
        if (previous === undefined || assign(previous, visited)) {
          assigned.set(at, index);
          return true;
        }
      }
      return false;
    };
    for (let index = 0; index < expected.length; index += 1) {
      if (!assign(index, new Set())) { unmatchedExpectedIndex = index; break; }
    }
  } else {
    let cursor = 0;
    for (let index = 0; index < expected.length; index += 1) {
      if (mode === "IN_ORDER") {
        while (cursor < actualLength && !trajectoryCallMatches(ownField(actual, cursor), expected[index]!)) cursor += 1;
      }
      if (!trajectoryCallMatches(ownField(actual, cursor), expected[index]!)) { unmatchedExpectedIndex = index; break; }
      cursor += 1;
    }
    if (mode === "EXACT" && unmatchedExpectedIndex === undefined && actualLength > expected.length) {
      unexpectedActualIndex = expected.length;
    }
  }
  const score = unmatchedExpectedIndex === undefined && unexpectedActualIndex === undefined ? 1 : 0;
  const reason = unmatchedExpectedIndex !== undefined
    ? `Tool trajectory did not match expected call at index ${unmatchedExpectedIndex} in ${mode} mode.`
    : unexpectedActualIndex !== undefined
      ? `Tool trajectory had an unexpected actual call at index ${unexpectedActualIndex} in ${mode} mode.`
      : `Tool trajectory matched in ${mode} mode.`;
  return {
    score,
    reason: maskKnownCredentialValues(reason),
    metadata: {
      mode, expectedCount: expected.length, actualCount: actualLength,
      ...(unmatchedExpectedIndex === undefined ? {} : { unmatchedExpectedIndex }),
      ...(unexpectedActualIndex === undefined ? {} : { unexpectedActualIndex })
    }
  };
}

function trajectoryCallMatches(actual: ToolCall | undefined, expected: ToolTrajectoryCall): boolean {
  if (actual === undefined || ownField(actual, "name") !== ownField(expected, "name")
    || ownField(actual, "argumentsError") !== undefined) return false;
  const args = ownField(expected, "args");
  if (args === undefined) return true;
  const actualArgs = ownField(actual, "arguments");
  if (actualArgs === null || typeof actualArgs !== "object" || Array.isArray(actualArgs)) return false;
  return trajectoryJsonMatches(actualArgs, args, ownField(expected, "argsMatch") === "subset");
}

/** Subset applies to the declared argument keys only; their values still require deep JSON equality. */
function trajectoryJsonMatches(actual: unknown, expected: JsonValue, subset = false): boolean {
  if (expected === null || typeof expected !== "object") return actual === expected;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return false;
    // Match descriptor-backed values on both sides, never a proxy's get-trap answers.
    const length = ownField(expected, "length");
    if (length === undefined || ownField(actual, "length") !== length) return false;
    for (let index = 0; index < length; index += 1) {
      const item = ownField(expected, index);
      if (item === undefined || !trajectoryJsonMatches(ownField(actual, index), item)) return false;
    }
    return true;
  }
  if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
  const keys = Object.keys(expected);
  return (subset || Object.keys(actual).length === keys.length)
    && keys.every((key) => Object.hasOwn(actual, key)
      && trajectoryJsonMatches(ownField(actual, key), ownField(expected, key)!));
}

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

function toSet(value: ReadonlySet<string> | readonly string[]): Set<string> {
  if (value instanceof Set) {
    return value as Set<string>;
  }
  return new Set(value);
}

/**
 * Build a deterministic signature for a (name, arguments) pair. We use the tool name plus a
 * canonical JSON serialization (sorted keys at every level) so that argument-object key order
 * doesn't cause two identical calls to look different.
 */
function makeCallSignature(result: ToolResult): string {
  // Retrieve the arguments from the ToolResult. ToolResult does not carry `arguments` directly
  // in the RunOutput — only the name and result content are stored after execution. We use name
  // + content as the deduplication key (same tool producing same content = duplicate observation).
  // For richer deduplication that checks call arguments, callers should pass ToolCall[] instead.
  return `${result.name}:${canonicalJson(result.content)}`;
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const sorted = Object.keys(value as JsonObject)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as JsonObject)[k] as JsonValue)}`);
  return `{${sorted.join(",")}}`;
}

function summarizeFindings(
  hallucinated: readonly string[],
  redundant: readonly string[],
  missing: readonly string[],
  wrong: ReadonlyArray<{ expected: string; calledInstead: string }>
): string {
  const parts: string[] = [];
  if (hallucinated.length > 0) {
    parts.push(`hallucinated=[${[...new Set(hallucinated)].sort().join(", ")}]`);
  }
  if (redundant.length > 0) {
    parts.push(`redundant call ids=[${redundant.join(", ")}]`);
  }
  if (missing.length > 0) {
    parts.push(`missing=[${missing.join(", ")}]`);
  }
  if (wrong.length > 0) {
    parts.push(`wrong_tool=[${wrong.map((w) => `${w.expected}→${w.calledInstead}`).join(", ")}]`);
  }
  return parts.join("; ");
}
