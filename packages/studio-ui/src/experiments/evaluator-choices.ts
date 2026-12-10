// The checks the Tests sheet offers, and the judge specs they make: one concern, pure. Each is a deterministic
// workflow eval judge that reads the turn (no model, no trace): it finishes as Done, no step failed, the answer
// mentions a word, or named steps ran. The words are the spec's (STUDIO-10X §4, §6.15: a judge is a check, said in
// plain words; verdict S1-r9 #3): steps are named as the map names them, never by node id, and resolved to their
// ids here. A check that needs words and has none, or names a step the map does not have, says so instead.

import type { StudioExperimentEvaluator } from "@omega/studio-protocol/client";

export type EvaluatorChoiceId = "succeeded" | "no-failed-steps" | "output-contains" | "nodes-completed" | "matches-reference";

export interface EvaluatorChoice {
  readonly id: EvaluatorChoiceId;
  readonly label: string;
  /** What the text field holds, for a choice that takes one. */
  readonly field?: string;
  /** What to do when that field is empty. */
  readonly need?: string;
}

export const EVALUATOR_CHOICES: readonly EvaluatorChoice[] = [
  { id: "succeeded", label: "Finishes as Done" },
  { id: "no-failed-steps", label: "Finishes without a failed step" },
  { id: "output-contains", label: "Answer mentions", field: "a word the right answer must have", need: "type a word the right answer must have" },
  { id: "nodes-completed", label: "These steps ran", field: "steps as the map names them, comma-separated", need: "name the steps, as the map names them" }
];

/**
 * The check offered only when some test has a reference output: the answer is exactly the test's reference output
 * (output.exact, its text taken from each test; a test with none is not scored).
 */
export const REFERENCE_CHOICE: EvaluatorChoice = { id: "matches-reference", label: "Answer matches the reference output" };

/** A step's node id from what someone typed: its name on the map or its id (any case); undefined when there is none. */
export type StepResolver = (typed: string) => string | undefined;

export interface EvaluatorForm {
  readonly checked: ReadonlySet<EvaluatorChoiceId>;
  readonly text: Readonly<Partial<Record<EvaluatorChoiceId, string>>>;
}

export const DEFAULT_EVALUATOR_FORM: EvaluatorForm = { checked: new Set<EvaluatorChoiceId>(["succeeded"]), text: {} };

/** The judge specs a form makes, or the reason it makes none. `step` reads the steps typed (default: as typed). */
export function evaluatorsOf(form: EvaluatorForm, step: StepResolver = (typed) => typed): { readonly evaluators: StudioExperimentEvaluator[] } | { readonly problem: string } {
  const evaluators: StudioExperimentEvaluator[] = [];
  for (const choice of [...EVALUATOR_CHOICES, REFERENCE_CHOICE]) {
    if (!form.checked.has(choice.id)) continue;
    const text = (form.text[choice.id] ?? "").trim();
    if (choice.field !== undefined && text === "") return { problem: `${choice.label}: ${choice.need ?? "fill it in"}.` };
    if (choice.id === "succeeded") evaluators.push({ kind: "workflow.status", params: { status: "succeeded" } });
    if (choice.id === "no-failed-steps") evaluators.push({ kind: "workflow.no_failed_steps" });
    if (choice.id === "output-contains") evaluators.push({ kind: "output.contains", params: { text } });
    if (choice.id === "matches-reference") evaluators.push({ kind: "output.exact", usesReference: true });
    if (choice.id === "nodes-completed") {
      const typed = text.split(",").map((item) => item.trim()).filter((item) => item !== "");
      const unknown = typed.find((item) => step(item) === undefined);
      if (unknown !== undefined) return { problem: `${choice.label}: no step is called “${unknown}” on this agent's map.` };
      evaluators.push({ kind: "workflow.node.completed", params: { ids: [...new Set(typed.map((item) => step(item)!))] } });
    }
  }
  return evaluators.length === 0 ? { problem: "Choose at least one check." } : { evaluators };
}
