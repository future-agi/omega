// The text of Run several inputs as the inputs it starts: one per line, blank lines skipped (one concern; no React).

import type { Json } from "../state/json-patch.js";
import { messageInput, type ComposerShape } from "../input/composer-shape.js";
import type { FormField } from "../input/form-schema.js";
import { valueProblems } from "../input/form-value.js";

/** The most inputs one batch takes (`POST /studio/v1/runs/batch`). */
export const BATCH_MAX = 100;

export type BatchInputs = { readonly inputs: readonly Json[] } | { readonly problem: string };

/**
 * One input per line: a message agent's lines are messages, any other agent's lines are JSON. Line numbers count blank lines.
 * `field` is what the agent declares that it takes: a line is held against it as the JSON box holds its input, because the
 * server starts a run with whatever it is sent.
 */
export function batchInputs(text: string, shape: ComposerShape, field?: FormField): BatchInputs {
  const lines = text.split(/\r?\n/).map((line, index) => ({ line: line.trim(), number: index + 1 })).filter((entry) => entry.line !== "");
  if (lines.length === 0) return { problem: "Paste at least one input, one per line." };
  if (lines.length > BATCH_MAX) return { problem: `Paste at most ${BATCH_MAX} inputs at once; this has ${lines.length}.` };
  const inputs: Json[] = [];
  for (const { line, number } of lines) {
    if (shape.kind === "message") { inputs.push(messageInput(shape, line)); continue; }
    let input: Json;
    try { input = JSON.parse(line) as Json; } catch {
      return { problem: `Line ${number} is not JSON. Write each input as JSON on one line${field?.kind === "object" ? "" : ', such as {"order_id": "A-1"}'}.` };
    }
    const wrong = field === undefined ? [] : valueProblems(field, input);
    if (wrong.length > 0) return { problem: `Line ${number}: ${wrong.map((item) => item.message).join(" ")}` };
    inputs.push(input);
  }
  return { inputs };
}
