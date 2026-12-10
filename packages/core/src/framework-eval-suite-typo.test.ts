import { describe, expect, it, vi } from "vitest";
import { agent, createOmega, evalSuite, type OmegaEvalSuiteLike } from "./framework.js";
import type { ModelProvider } from "./types.js";

const intendedJudges = [{ kind: "output.contains", params: { text: "MUST-APPEAR" } }];
type Form = "shorthand" | "full";
type Level = "suite" | "case";

function suiteWithKey(form: Form, level: Level, key: string): OmegaEvalSuiteLike {
  const item: Record<string, unknown> = { input: "hello" };
  const suite: Record<string, unknown> = { cases: [item] };
  if (form === "full") {
    suite.id = "checks";
    item.id = "one";
  } else {
    suite.name = "Checks";
  }
  (level === "suite" ? suite : item)[key] = intendedJudges;
  // JSON/JavaScript callers do not get excess-property checks from TypeScript.
  return JSON.parse(JSON.stringify(suite)) as OmegaEvalSuiteLike;
}

function evaluationApp() {
  const generate = vi.fn(async () => ({ content: "hello" }));
  const provider: ModelProvider = { id: "eval-typo-fixture", supports: ["text"], generate };
  return {
    generate,
    app: createOmega({
      providers: [provider],
      agents: [agent({ name: "Evaluator", instructions: "Repeat the request.", model: provider.id, tools: [], memory: false })]
    })
  };
}

describe("CLI-EVAL-001 SDK judge declarations", () => {
  for (const form of ["shorthand", "full"] as const) {
    for (const level of ["suite", "case"] as const) {
      describe(`${form} ${level} declarations`, () => {
        it.each(["judge", "Judges", "judgse"])(
          "CLI-EVAL-001 refuses %s instead of reporting an unscored pass",
          async (key) => {
            const suite = suiteWithKey(form, level, key);
            const { app, generate } = evaluationApp();
            const path = level === "suite" ? "$" : "$.cases[0]";
            const error = `Unexpected eval key ${JSON.stringify(key)} at ${path}.${key}; did you mean "judges"?`;
            await expect(app.evaluate(suite)).rejects.toThrow(error);
            expect(generate).not.toHaveBeenCalled();
            expect(() => evalSuite(suite)).toThrow(error);
          }
        );

        it("keeps correctly spelled judges executing and failing the missing-text check", async () => {
          const { app, generate } = evaluationApp();
          const result = await app.evaluate(suiteWithKey(form, level, "judges"));
          expect(result).toMatchObject({ passed: false, score: 0 });
          expect(result.caseResults[0]?.judgeResults).toHaveLength(1);
          expect(generate).toHaveBeenCalledTimes(1);
        });
      });
    }
  }

  it("CLI-EVAL-001 checks suite typos before generating default shorthand cases", () => {
    const suite = JSON.parse('{"name":"Checks","judge":[]}') as OmegaEvalSuiteLike;
    expect(() => evalSuite(suite)).toThrow('Unexpected eval key "judge" at $.judge; did you mean "judges"?');
  });

  it("CLI-EVAL-001 reports the original case index through runEval", async () => {
    const suite = JSON.parse(JSON.stringify({
      id: "checks",
      cases: [{ id: "first", input: "hello" }, { id: "second", input: "hello", judge: intendedJudges }]
    })) as OmegaEvalSuiteLike;
    const { app, generate } = evaluationApp();
    await expect(app.runEval(suite)).rejects.toThrow('Unexpected eval key "judge" at $.cases[1].judge; did you mean "judges"?');
    expect(generate).not.toHaveBeenCalled();
  });

  it("keeps intentional judge-free smoke suites and nested judge metadata", async () => {
    const { app, generate } = evaluationApp();
    const result = await app.evaluate({
      name: "Smoke",
      description: "Deliberately unscored",
      metadata: { judge: "suite metadata" },
      cases: [{ input: "hello", metadata: { judgse: "case metadata" } }]
    });
    expect(result).toMatchObject({ passed: true, score: 1 });
    expect(result.caseResults[0]).toMatchObject({ passed: true, score: 1, judgeResults: [] });
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("keeps judge metadata when an own judges key exists on the same object", async () => {
    const suite = JSON.parse(JSON.stringify({
      id: "checks",
      judges: [],
      judge: "suite metadata",
      cases: [{ id: "one", input: "hello", judges: [], judge: "case metadata" }]
    })) as OmegaEvalSuiteLike;
    const { app } = evaluationApp();
    const result = await app.evaluate(suite);
    expect(result).toMatchObject({ passed: true, score: 1 });
    expect(result.caseResults[0]?.judgeResults).toEqual([]);
  });

  it("keeps expectedOutputContains shorthand judges", async () => {
    const { app } = evaluationApp();
    const result = await app.evaluate({
      name: "Shorthand",
      cases: [{ input: "hello", expectedOutputContains: "MUST-APPEAR" }]
    });
    expect(result).toMatchObject({ passed: false, score: 0 });
    expect(result.caseResults[0]?.judgeResults).toHaveLength(1);
  });
});
