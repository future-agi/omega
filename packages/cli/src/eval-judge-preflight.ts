/**
 * Checks the judges of a suite or a scenario before the first model call. A judge's settings were read when it scored,
 * so one wrong setting in the last case ended the command after every earlier case was run, paid for and thrown away.
 */
import {
  evaluateJudge,
  type EvalJudgeSpec,
  type EvalSuite,
  type RunOutput,
  type SimulationScenario,
} from "@omega/core";
import { cutForDisplay } from "./display-cut.js";
import { ownField } from "./own-fields.js";

/** An answer with nothing in it: scoring it reads a judge's settings and nothing else. */
const NO_ANSWER: RunOutput = {
  id: "none",
  agentId: "none",
  sessionId: "none",
  traceId: "none",
  content: "",
  messages: [],
  toolResults: [],
  learningItems: [],
  memoriesWritten: [],
};

/** The model route of a run: the id it is named by, and every id a judge's `provider` finds a model under. */
interface ModelRoute {
  readonly id: string;
  readonly registry: { has(id: string): boolean };
}

/** Throws, naming the case and the judge, when a judge of `suite` cannot score on `route`. */
export function assertSuiteJudgesRun(suite: EvalSuite, route: ModelRoute): void {
  for (const item of suite.cases) {
    const turns = ownField(item, "turns");
    const referenced =
      turns !== undefined && turns.every((turn) => ownField(turn, "expectedOutput") !== undefined);
    for (const judge of [
      ...(ownField(suite, "judges") ?? []),
      ...(ownField(item, "judges") ?? []),
    ]) {
      if (judge.kind === "model.judge" || judge.kind === "model-judge") {
        const params = ownField(judge, "params") ?? {};
        const rubric = ["rubric", "criteria", "prompt"]
          .map((key) => ownField(params, key))
          .find((text) => text != null);
        if (typeof rubric !== "string" || rubric.trim() === "")
          throw judgeError(
            judge,
            `case ${item.id}`,
            `${judge.kind} requires string param: rubric (or criteria / prompt)`,
          );
        const provider = ownField(params, "provider");
        if (
          provider === undefined ||
          (typeof provider === "string" && route.registry.has(provider))
        )
          continue;
        throw judgeError(
          judge,
          `case ${item.id}`,
          `its "provider" is ${JSON.stringify(provider)}, and omega eval has only ${JSON.stringify(route.id)}. Leave "provider" out, or grade with another model from code: app.evaluate takes a judgeProvider`,
        );
      }
      // A turn's expectedOutput stands in for the text of these two.
      if (referenced && (judge.kind === "output.exact" || judge.kind === "output.contains"))
        continue;
      assertJudgeScores(judge, `case ${item.id}`);
    }
  }
}

/** The same for `omega simulate`, which has no model judge. */
export function assertScenarioJudgesRun(scenario: SimulationScenario): void {
  for (const turn of scenario.turns) {
    for (const judge of [
      ...(ownField(scenario, "judges") ?? []),
      ...(ownField(turn, "judges") ?? []),
    ]) {
      if (judge.kind === "model.judge" || judge.kind === "model-judge") {
        throw judgeError(
          judge,
          `turn ${turn.id}`,
          "omega simulate has no model judge. omega eval has one, also for a case with several turns",
        );
      }
      assertJudgeScores(judge, `turn ${turn.id}`);
    }
  }
}

function assertJudgeScores(judge: EvalJudgeSpec, where: string): void {
  try {
    evaluateJudge(judge, NO_ANSWER, []);
  } catch (error) {
    throw judgeError(
      judge,
      where,
      error instanceof Error ? error.message.replace(/\.$/u, "") : String(error),
    );
  }
}

function judgeError(judge: EvalJudgeSpec, where: string, reason: string): Error {
  return new Error(
    `Judge ${cutForDisplay(judge.id ?? judge.kind, 60)} of ${cutForDisplay(where, 80)} cannot score: ${reason}.\nNothing was run.`,
  );
}
