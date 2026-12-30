import type { EvalJudgeSpec, EvalSuite, SimulationScenario } from "@omega/core";
import { describe, expect, it } from "vitest";
import { assertScenarioJudgesRun, assertSuiteJudgesRun } from "./eval-judge-preflight.js";

const route = {
  id: "desk-model",
  registry: { has: (id: string) => ["desk-model", "echo"].includes(id) },
};
const judge = (spec: object): EvalJudgeSpec => spec as EvalJudgeSpec;
const suite = (...judges: object[]): EvalSuite => ({
  id: "s",
  cases: [
    {
      id: "good",
      input: "Hi",
      judges: [judge({ kind: "output.contains", params: { text: "Hi" } })],
    },
    { id: "last", input: "Yo", judges: judges.map(judge) },
  ],
});

describe("the judges of a suite, before the first model call", () => {
  it.each([
    [
      { id: "same", kind: "output.exact", params: { value: "Hello." } },
      "Judge same of case last cannot score: output.exact requires string param: text.\nNothing was run.",
    ],
    [
      { kind: "output.regex", params: { pattern: "(" } },
      "Judge output.regex of case last cannot score: Invalid regular expression: /(/: Unterminated group.\nNothing was run.",
    ],
    [
      { kind: "model.judge", params: { rubric: "Is polite.", provider: "openai:big" } },
      'Judge model.judge of case last cannot score: its "provider" is "openai:big", and omega eval has only "desk-model". Leave "provider" out, or grade with another model from code: app.evaluate takes a judgeProvider.\nNothing was run.',
    ],
    [
      { kind: "model.judge", params: { rubric: " " } },
      "Judge model.judge of case last cannot score: model.judge requires string param: rubric (or criteria / prompt).\nNothing was run.",
    ],
  ])("refuses %j", (spec, message) => {
    expect(() => assertSuiteJudgesRun(suite(spec), route)).toThrow(new Error(message));
  });

  it("takes judges that can score, whatever they would say of the answer", () => {
    const judges = [
      { kind: "output.contains", params: { text: "never said" } },
      { kind: "tool.called", params: { name: "lookup" } },
      { kind: "model.judge", params: { rubric: "Is polite." } },
      { kind: "model.judge", params: { rubric: "Is polite.", provider: "desk-model" } },
      { kind: "model-judge", params: { rubric: "Is polite.", provider: "echo" } }, // another id of the same route
    ];
    expect(() => assertSuiteJudgesRun(suite(...judges), route)).not.toThrow();
  });

  it("lets the turns of a conversation bring the text, and only when all of them do", () => {
    const talk = (...expected: (string | undefined)[]): EvalSuite => ({
      id: "s",
      judges: [judge({ kind: "output.exact" })],
      cases: [
        {
          id: "talk",
          turns: expected.map((text) => ({
            input: "Hi",
            ...(text === undefined ? {} : { expectedOutput: text }),
          })),
        },
      ],
    });
    expect(() => assertSuiteJudgesRun(talk("Hello.", "Bye."), route)).not.toThrow();
    expect(() => assertSuiteJudgesRun(talk("Hello.", undefined), route)).toThrow(
      "Judge output.exact of case talk",
    );
  });
});

it("refuses a model judge and a judge without its setting in a scenario", () => {
  const scenario = (spec: object): SimulationScenario => ({
    id: "talk",
    turns: [
      { id: "one", input: "Hi" },
      { id: "two", input: "Yo", judges: [judge(spec)] },
    ],
  });
  expect(() =>
    assertScenarioJudgesRun(scenario({ kind: "model.judge", params: { rubric: "r" } })),
  ).toThrow("Judge model.judge of turn two cannot score: omega simulate has no model judge.");
  expect(() => assertScenarioJudgesRun(scenario({ kind: "tool.called" }))).toThrow(
    "Judge tool.called of turn two cannot score: tool.called requires string param: name.\nNothing was run.",
  );
  expect(() =>
    assertScenarioJudgesRun(scenario({ kind: "tool.called", params: { name: "a" } })),
  ).not.toThrow();
});
