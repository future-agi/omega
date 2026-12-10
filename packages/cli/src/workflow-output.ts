import { maskEchoedValue, maskJsonDocumentText } from "./environment-variable-name.js";
import { workflowApprovalDisplayText } from "./workflow-approval-display.js";
import { stringifyWorkflowDisplayJson } from "./workflow-display-json.js";

export interface WorkflowOutputWriter { write(text: string): unknown }
export type WorkflowOutputTarget = { readonly kind: "writer"; readonly writer: WorkflowOutputWriter } | { readonly kind: "default"; readonly channel: "stdout" | "stderr" };
/**
 * A count the CLI itself made (steps, checkpoints, events): written as its digits, outside the value masker. A short
 * whole value such as "2" is the start of any credential value that begins with "2", so the masker redacts it at the
 * end of a text; a count holds no secret.
 */
export interface WorkflowCount { readonly count: number }

/** `count` as a {@link WorkflowCount} line part. */
export function workflowCount(count: number): WorkflowCount {
  return { count };
}

/** A row: one masked text, or parts joined in order (texts masked one by one, counts as digits). */
export type WorkflowOutputLine = string | readonly (string | WorkflowCount)[];

export type WorkflowOutput =
  | { readonly text: string }
  | { readonly lines: readonly WorkflowOutputLine[] }
  | { readonly json: unknown };

function countText(part: WorkflowCount): string {
  return Number.isSafeInteger(part.count) && part.count >= 0 ? String(part.count) : "[redacted]";
}

function workflowOutputLineText(line: WorkflowOutputLine): string {
  if (typeof line === "string") return workflowApprovalDisplayText(line);
  return line.map((part) => (typeof part === "string" ? workflowApprovalDisplayText(part) : countText(part))).join("");
}

/**
 * The ONE masking seam. All layers only hide; keep r3's strict shape heuristics,
 * canonical JSON masking, unreadable-store refusal and surrogate handling intact.
 * A future shared masker replaces this function, not the workflow sinks.
 * The imports form a function-only cycle: neither formatting module emits or
 * calls a function during module initialization.
 */
export function maskWorkflowOutput(text: string, mode: "text" | "json" = "text"): string {
  return mode === "json" ? maskJsonDocumentText(text) : maskEchoedValue(text);
}

/**
 * The only workflow-family emitter. Text is one untrusted row; lines are explicit
 * authored row boundaries, NOT a string to split before sanitizing. Every row is
 * masked before terminal sanitization (and masked again after control removal).
 * JSON is masked in canonical form before escaping. One authored LF terminates
 * each receipt; no untrusted value can introduce a physical row through this API.
 */
export function writeWorkflowOutput(target: WorkflowOutputTarget, output: WorkflowOutput): void {
  const text = "json" in output ? stringifyWorkflowDisplayJson(output.json)
    : "lines" in output ? output.lines.map(workflowOutputLineText).join("\n")
    : workflowApprovalDisplayText(output.text);
  const writer = target.kind === "writer" ? target.writer : (target.channel === "stdout" ? process.stdout : process.stderr);
  writer.write(text + "\n");
}

/**
 * Existing defaults: cli-main/run-store/claim/dispatch-receipt wrote directly to
 * process streams; init used io.stdout/stderr ?? process.stdout/stderr. Preserve
 * those defaults HERE ONLY. Resolve the stream at write time so runMain's masking,
 * help folding and test capture wrappers are not bypassed by an early bound write.
 * An explicit caller writer (init's io, or an embedder) always takes precedence.
 */
export function workflowOutputWriter(channel: "stdout" | "stderr", writer?: WorkflowOutputWriter): WorkflowOutputTarget {
  // A default target is a descriptor, never an exposed raw stream or bound write.
  return writer === undefined ? { kind: "default", channel } : { kind: "writer", writer };
}

// Caller objects are never inspected for discriminants or mutated. Keep their
// receiver intact: write may depend on this, and channel/kind may be metadata.
