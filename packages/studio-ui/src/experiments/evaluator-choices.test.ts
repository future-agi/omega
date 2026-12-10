import { describe, expect, it } from "vitest";
import { STUDIO_EXPERIMENT_JUDGE_KINDS } from "@omega/studio-protocol/client";
import { DEFAULT_EVALUATOR_FORM, EVALUATOR_CHOICES, evaluatorsOf, type EvaluatorChoiceId } from "./evaluator-choices.js";

/** The map's steps by name: Support's, as the sample names them. */
const STEPS: Readonly<Record<string, string>> = { "look up order": "lookup", "draft reply": "draft", "write the reply": "reply", answer: "final" };
const step = (typed: string) => STEPS[typed.toLowerCase()] ?? (Object.values(STEPS).includes(typed) ? typed : undefined);

const form = (checked: EvaluatorChoiceId[], text: Partial<Record<EvaluatorChoiceId, string>> = {}) => ({ checked: new Set(checked), text });

describe("Experiment evaluator choices", () => {
  it("the checks are said in the spec's words (§4, §6.15): no run, node, output or id in a label", () => {
    expect(EVALUATOR_CHOICES.map((choice) => choice.label)).toEqual(["Finishes as Done", "Finishes without a failed step", "Answer mentions", "These steps ran"]);
    for (const choice of EVALUATOR_CHOICES) expect(`${choice.label} ${choice.field ?? ""}`).not.toMatch(/\b(run|node|nodes|output|ids?)\b/i);
  });

  it("steps are typed as the map names them and sent as their ids; a step the map does not have is named back", () => {
    expect(evaluatorsOf(form(["nodes-completed"], { "nodes-completed": "Draft reply, write the reply, draft" }), step))
      .toEqual({ evaluators: [{ kind: "workflow.node.completed", params: { ids: ["draft", "reply"] } }] });
    expect(evaluatorsOf(form(["nodes-completed"], { "nodes-completed": "Draft reply, Refund" }), step))
      .toEqual({ problem: "These steps ran: no step is called “Refund” on this agent's map." });
  });

  it("the default scores whether the run succeeded", () => {
    expect(evaluatorsOf(DEFAULT_EVALUATOR_FORM)).toEqual({ evaluators: [{ kind: "workflow.status", params: { status: "succeeded" } }] });
  });

  it("every choice makes a deterministic judge the server accepts, with its words", () => {
    const made = evaluatorsOf(form(["succeeded", "no-failed-steps", "output-contains", "nodes-completed"], {
      "output-contains": " fast ", "nodes-completed": "route, final,,"
    }));
    expect(made).toEqual({
      evaluators: [
        { kind: "workflow.status", params: { status: "succeeded" } },
        { kind: "workflow.no_failed_steps" },
        { kind: "output.contains", params: { text: "fast" } },
        { kind: "workflow.node.completed", params: { ids: ["route", "final"] } }
      ]
    });
    if ("evaluators" in made) for (const evaluator of made.evaluators) expect(STUDIO_EXPERIMENT_JUDGE_KINDS).toContain(evaluator.kind);
    expect(EVALUATOR_CHOICES).toHaveLength(4);
  });

  it("a choice that needs words and has none, or no choice at all, says so instead", () => {
    expect(evaluatorsOf(form(["output-contains"]))).toEqual({ problem: "Answer mentions: type a word the right answer must have." });
    expect(evaluatorsOf(form([]))).toEqual({ problem: "Choose at least one check." });
  });
});
