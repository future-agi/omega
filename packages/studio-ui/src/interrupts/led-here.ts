// "What led here" on a decision card (STUDIO-10X §6.8, G18): one concern, pure. The output of the step that ran just
// before the step that asks, quoted from that step's record, never paraphrased: its text, or its fields as
// `route “note” · reason “…”`. The same output is "what is being approved" on an approval step's card.

import type { StudioRunView } from "@omega/studio-protocol/client";
import { nodeStepPlace } from "../graph/map-moment.js";
import { answerShape, fieldText } from "../render/answer-shape.js";

export interface LedHere {
  readonly nodeId: string;
  /** The step's number in the turn (1 is the first). */
  readonly step: number;
  readonly output: unknown;
  /** The quote: the output's text, or its fields, as recorded. */
  readonly quote: string;
  /** The quote already carries its own quotation marks (fields as `key “value”`): it is not quoted again. */
  readonly marked: boolean;
}

/** A recorded output as one quotable line (fields as `key “value”`, joined by " · "). */
export function quoteOf(output: unknown): string {
  const shape = answerShape(output);
  switch (shape.kind) {
    case "empty": return "";
    case "text": return shape.text;
    case "fields": return shape.fields.map((field) => `${field.key} “${fieldText(field.value)}”`).join(" · ");
    case "json": return fieldText(shape.value);
  }
}

/** The step that ran just before `nodeId` asked, in the run's record; undefined when nothing ran before it. */
export function ledHere(view: StudioRunView | undefined, nodeId: string): LedHere | undefined {
  const steps = view?.steps ?? [];
  const asking = steps.findIndex((step) => step.nodeId === nodeId);
  const before = (asking < 0 ? steps : steps.slice(0, asking)).filter((step) => step.status === "succeeded" && step.nodeId !== nodeId);
  const step = before.at(-1);
  if (step === undefined) return undefined;
  const output = step.kind === "tool" ? step.toolResult?.content ?? step.output : step.output;
  const quote = quoteOf(output);
  // Numbered as the story numbers steps: the input and the answer are not steps (0: it was the turn's input).
  const number = steps.slice(0, steps.indexOf(step) + 1).filter((item) => item.kind !== "input" && item.kind !== "output").length;
  return quote === "" ? undefined : { nodeId: step.nodeId, step: step.kind === "input" ? 0 : number, output, quote, marked: answerShape(output).kind === "fields" };
}

/**
 * The step's number on the "step N ▸" link as the step panel and the fork panel number it (graph/map-moment.ts
 * nodeStepPlace: "step 2 of 4", "Edit … at step 2"), so the link and the step it opens say one number; the story's
 * count (`led.step`) where the run's checkpoints do not place it.
 */
export function ledStepNumber(view: StudioRunView | undefined, led: Pick<LedHere, "nodeId" | "step">): number {
  if (view === undefined || !Array.isArray(view.checkpoints) || !Array.isArray(view.steps)) return led.step;
  return nodeStepPlace({ view, checkpoints: view.checkpoints }, led.nodeId)?.step ?? led.step;
}
