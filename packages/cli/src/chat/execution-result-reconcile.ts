/**
 * Bounded reconciliation for an internally contradictory exact-answer draft.
 *
 * A successful local executor may print an explicit final-value marker while the model later
 * settles a different `FINAL ANSWER` value. The executor is model-authored and therefore is not a
 * trusted oracle: this module never rewrites an answer or certifies the printed value. It only
 * detects one narrow contradiction so the existing tools-off post-answer budget can ask the model
 * to reconcile the original task, completed evidence, computation, and draft once.
 */
import type { JsonValue, ToolResult } from "@omega/core";

const LOCAL_EXECUTOR_NAMES: ReadonlySet<string> = new Set(["shell", "terminal_exec"]);
const MAX_RESULT_TEXT_CHARS = 16_000;
const MAX_MARKER_VALUE_CHARS = 256;
const NUMERIC_ATOM = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?`;
const NUMERIC_VALUE_RE = new RegExp(String.raw`^${NUMERIC_ATOM}(?:\s*,\s*${NUMERIC_ATOM})*$`, "u");
const EXECUTOR_FINAL_MARKER_RE = new RegExp(
  String.raw`(?:^|\r?\n)\s*FINAL(?:[_ -](?:NUMERICAL[_ -]?VALUE|ANSWER|RESULT|VALUE))?\s*[:=]\s*([^\r\n]{1,${MAX_MARKER_VALUE_CHARS}})`,
  "giu",
);
const DRAFT_FINAL_MARKER_RE = new RegExp(
  String.raw`(?:^|\r?\n)\s*FINAL[ _-]ANSWER\s*:\s*([^\r\n]{1,${MAX_MARKER_VALUE_CHARS}})`,
  "giu",
);

export interface ExecutionResultReconciliationGate {
  readonly mismatch: boolean;
  /** Untrusted value printed by the latest unambiguous successful local-executor result. */
  readonly observed?: string;
  /** Value in the settled draft's explicit final-answer marker. */
  readonly draft?: string;
}

function appendJsonStrings(value: JsonValue, out: string[], remaining: { value: number }, depth = 0): void {
  if (remaining.value <= 0 || depth > 8) return;
  if (typeof value === "string") {
    const slice = textStart(value, remaining.value);
    out.push(slice);
    remaining.value -= slice.length;
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) appendJsonStrings(item, out, remaining, depth + 1);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) appendJsonStrings(item, out, remaining, depth + 1);
  }
}

function toolResultText(result: ToolResult): string {
  const parts: string[] = [];
  appendJsonStrings(result.content, parts, { value: MAX_RESULT_TEXT_CHARS });
  return parts.join("\n");
}

function stripMarkerDecoration(value: string): string {
  let normalized = value.trim();
  const wrappingPairs: readonly (readonly [string, string])[] = [["`", "`"], ["\"", "\""], ["'", "'"]];
  for (const [open, close] of wrappingPairs) {
    if (normalized.startsWith(open) && normalized.endsWith(close) && normalized.length >= 2) {
      normalized = normalized.slice(open.length, -close.length).trim();
      break;
    }
  }
  return normalized;
}

function canonicalNumericValue(value: string): string | undefined {
  const stripped = stripMarkerDecoration(value);
  if (!NUMERIC_VALUE_RE.test(stripped)) return undefined;
  return stripped
    .split(",")
    .map((part) => Number(part.trim()))
    .map((part) => Object.is(part, -0) ? "0" : String(part))
    .join(",");
}

function markerValues(text: string, pattern: RegExp): readonly { readonly raw: string; readonly canonical: string }[] {
  pattern.lastIndex = 0;
  const values: { raw: string; canonical: string }[] = [];
  for (const match of text.matchAll(pattern)) {
    const raw = stripMarkerDecoration(match[1] ?? "");
    const canonical = canonicalNumericValue(raw);
    if (canonical !== undefined) values.push({ raw, canonical });
  }
  return values;
}

function oneUnambiguousMarker(
  values: readonly { readonly raw: string; readonly canonical: string }[],
): { readonly raw: string; readonly canonical: string } | undefined {
  if (values.length === 0) return undefined;
  const distinct = new Set(values.map((value) => value.canonical));
  return distinct.size === 1 ? values.at(-1) : undefined;
}

function latestExecutorMarker(
  toolResults: readonly ToolResult[],
): { readonly raw: string; readonly canonical: string } | undefined {
  for (let index = toolResults.length - 1; index >= 0; index -= 1) {
    const result = toolResults[index];
    if (result === undefined || !result.ok || !LOCAL_EXECUTOR_NAMES.has(result.name)) continue;
    const values = markerValues(toolResultText(result), EXECUTOR_FINAL_MARKER_RE);
    if (values.length === 0) continue;
    return oneUnambiguousMarker(values);
  }
  return undefined;
}

/**
 * Detect only a concrete numerical contradiction. Failed tools, unresolved strings, missing final
 * markers, and ambiguous/conflicting values do not open an audit.
 */
export function executionResultReconciliationGate(input: {
  readonly draft: string;
  readonly toolResults: readonly ToolResult[];
}): ExecutionResultReconciliationGate {
  const observed = latestExecutorMarker(input.toolResults);
  const draft = oneUnambiguousMarker(markerValues(String(input.draft ?? ""), DRAFT_FINAL_MARKER_RE));
  if (observed === undefined || draft === undefined || observed.canonical === draft.canonical) {
    return { mismatch: false };
  }
  return { mismatch: true, observed: observed.raw, draft: draft.raw };
}

function promptJson(value: string): string {
  return JSON.stringify(value)
    .replace(/</gu, "\\u003c")
    .replace(/>/gu, "\\u003e")
    .replace(/&/gu, "\\u0026");
}

export function executionResultReconciliationInstruction(
  gate: ExecutionResultReconciliationGate,
): string {
  if (!gate.mismatch || gate.observed === undefined || gate.draft === undefined) return "";
  return [
    "[execution result reconciliation] Do NOT call tools or browse. Return one complete replacement answer only.",
    "The draft's explicit final-answer value disagrees with the latest unambiguous explicit final-value marker from a successful local executor.",
    "This is an internal contradiction, not proof that the executor value is correct: the executor and its script are model-authored and are not an oracle.",
    "Reconcile the original answer contract, the completed source evidence, the formula/aggregation in the bounded tool receipt, and the draft. If the local computation used the requested inputs and operation, correct the draft to it. If the computation used the wrong inputs, granularity, unit, or operation, correct the answer from the already-collected evidence instead.",
    "Preserve every required terminal marker, unit, scale, sign, rounding rule, ordering rule, and answer-only constraint from the original task.",
    `<executor-marker-json>${promptJson(gate.observed)}</executor-marker-json>`,
    `<draft-marker-json>${promptJson(gate.draft)}</draft-marker-json>`,
  ].join("\n");
}

export function executionResultReconciliationReceipt(): string {
  return "Execution-result reconciliation: the exact-answer draft conflicts with a successful local executor marker; requesting one tools-off contract check without treating either value as an oracle.";
}

export function executionResultReconciliationUnresolvedReceipt(): string {
  return "Execution-result reconciliation warning: the bounded audit left the draft and local executor marker in conflict; the executor output was not auto-promoted.";
}
import { textStart } from "../society/text-start.js";
