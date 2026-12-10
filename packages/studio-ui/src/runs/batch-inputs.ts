// The text of Run several inputs as the inputs it starts: one per line, blank lines skipped (one concern; no React).

import type { Json } from "../state/json-patch.js";
import { messageInput, type ComposerShape } from "../input/composer-shape.js";

/** The most inputs one batch takes (`POST /studio/v1/runs/batch`). */
export const BATCH_MAX = 100;

export type BatchInputs = { readonly inputs: readonly Json[] } | { readonly problem: string };

/** One input per line: a message agent's lines are messages, any other agent's lines are JSON. Line numbers count blank lines. */
export function batchInputs(text: string, shape: ComposerShape): BatchInputs {
  const lines = text.split(/\r?\n/).map((line, index) => ({ line: line.trim(), number: index + 1 })).filter((entry) => entry.line !== "");
  if (lines.length === 0) return { problem: "Paste at least one input, one per line." };
  if (lines.length > BATCH_MAX) return { problem: `Paste at most ${BATCH_MAX} inputs at once; this has ${lines.length}.` };
  const inputs: Json[] = [];
  for (const { line, number } of lines) {
    if (shape.kind === "message") { inputs.push(messageInput(shape, line)); continue; }
    try { inputs.push(JSON.parse(line) as Json); } catch {
      return { problem: `Line ${number} is not JSON. Write each input as JSON on one line, such as {"order_id": "A-1"}.` };
    }
  }
  return { inputs };
}
