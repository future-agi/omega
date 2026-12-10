import { describe, expect, it, vi } from "vitest";
import {
  EvalRunner,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  assertEvalSuite,
  parseEvalSuite,
  type ModelProvider
} from "./index.js";

const intendedJudges = [{ kind: "output.exact" as const, params: { text: "expected" } }];
const levels = ["suite", "case"] as const;
type Level = (typeof levels)[number];

function minimalSuite() {
  return { id: "suite", cases: [{ id: "case", input: "actual" }] };
}

function suiteWithKey(level: Level, key: string, value: unknown = intendedJudges) {
  const suite = minimalSuite();
  Object.assign(level === "suite" ? suite : suite.cases[0]!, { [key]: value });
  return suite;
}

function runner() {
  const generate = vi.fn(async () => ({ content: "actual" }));
  const provider: ModelProvider = { id: "eval-key-test", supports: ["text"], generate };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace });
  return {
    generate,
    trace,
    runner: new EvalRunner({
      runtime,
      agent: {
        id: "eval-key-agent",
        name: "Eval key agent",
        instructions: "Return the input.",
        model: provider.id,
        sandbox: { mode: "none" }
      }
    })
  };
}

// These tests import only APIs present at RC1; the negative cases fail there because
// validation accepts the typo, not because a new helper or export is missing.
describe("eval suite judges-key validation", () => {
  for (const level of levels) {
    const path = level === "suite" ? "$" : "$.cases[0]";

    describe(`${level} keys`, () => {
      it.each([
        "judge", "Judges", "judgse", "JUDGES", "JUDGE",
        "udges", "judes", "judgs", // deletion, including leading and interior characters
        "xudges", "judgez", // substitution
        "xjudges", "juudges", "judgesx", // insertion
        "ujdges", "judegs" // adjacent transposition
      ])("rejects %s without own judges and names the key and JSON path", (key) => {
        const suite = suiteWithKey(level, key);
        for (const validate of [parseEvalSuite, assertEvalSuite]) {
          const check = () => validate(suite);
          expect(check).toThrow(`${path}.${key}`);
          expect(check).toThrow(JSON.stringify(key));
          expect(check).toThrow('did you mean "judges"?');
        }
      });

      it.each(["ju.dges", 'judges"'])("quotes non-identifier key %s in the JSON path", (key) => {
        expect(() => parseEvalSuite(suiteWithKey(level, key))).toThrow(
          `${path}[${JSON.stringify(key)}]`
        );
      });

      it.each(["description", "tags", "notes", "judg", "judgseX", "JUDGSE", "judgeNotes"])(
        "preserves unrelated or more distant metadata key %s without judges",
        (key) => {
          const suite = suiteWithKey(level, key, "metadata");
          expect(parseEvalSuite(suite)).toBe(suite);
        }
      );

      it.each([intendedJudges, [], undefined])("preserves judge metadata with own judges %j", (judges) => {
        const suite = suiteWithKey(level, "judge");
        const item = level === "suite" ? suite : suite.cases[0]!;
        Object.assign(item, { judges, Judges: "metadata", judgse: "metadata" });
        expect(parseEvalSuite(suite)).toBe(suite);
        expect(item).toHaveProperty("judge", intendedJudges);
      });

      it("still validates an invalid own judges value rather than treating it as absent", () => {
        const suite = suiteWithKey(level, "judge");
        Object.assign(level === "suite" ? suite : suite.cases[0]!, { judges: null });
        expect(() => parseEvalSuite(suite)).toThrow(`${path}.judges must be an array.`);
      });

      it("does not let an inherited judges property suppress the check", () => {
        const suite = suiteWithKey(level, "judge");
        Object.setPrototypeOf(level === "suite" ? suite : suite.cases[0]!, { judges: intendedJudges });
        expect(() => parseEvalSuite(suite)).toThrow(`${path}.judge`);
      });

      it("checks each object independently of judges declared on the other level", () => {
        const suite = suiteWithKey(level, "judge");
        Object.assign(level === "suite" ? suite.cases[0]! : suite, { judges: intendedJudges });
        expect(() => parseEvalSuite(suite)).toThrow(`${path}.judge`);
      });

      it.each([null, "metadata", []])("rejects a reserved typo independently of its value %j", (value) => {
        expect(() => parseEvalSuite(suiteWithKey(level, "judge", value))).toThrow(`${path}.judge`);
      });

      it.each(["judge", "Judges", "judgse"])("stops %s before any provider call or suite trace", async (key) => {
        const { runner: evaluator, generate, trace } = runner();
        await expect(evaluator.runSuite(suiteWithKey(level, key))).rejects.toThrow(`${path}.${key}`);
        expect(generate).not.toHaveBeenCalled();
        expect(await trace.list()).toEqual([]);
      });
    });
  }

  it("reports the actual case index", () => {
    const suite = minimalSuite();
    suite.cases.push({ id: "second", input: "actual", ...{ judge: intendedJudges } });
    expect(() => parseEvalSuite(suite)).toThrow("$.cases[1].judge");
  });

  it("keeps suite description and tags and case notes without any judges", () => {
    const suite = {
      ...minimalSuite(),
      description: "A judge-free smoke run",
      tags: ["smoke"],
      cases: [{ id: "case", input: "actual", notes: "Deliberately unscored" }]
    };
    expect(parseEvalSuite(suite)).toBe(suite);
  });

  it("does not inspect nested metadata keys", () => {
    const suite = {
      ...minimalSuite(),
      metadata: { judge: intendedJudges, Judges: "metadata" },
      cases: [{ id: "case", input: "actual", metadata: { judgse: intendedJudges } }]
    };
    expect(parseEvalSuite(suite)).toBe(suite);
  });

  it("keeps the documented score 1 and pass for genuinely judge-free suites", async () => {
    const { runner: evaluator, generate } = runner();
    const result = await evaluator.runSuite({ ...minimalSuite(), ...{ description: "Smoke", tags: ["smoke"] } });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ passed: true, score: 1 });
    expect(result.caseResults[0]).toMatchObject({ passed: true, score: 1, judgeResults: [] });
  });

  it("keeps recognized judges scoring normally alongside judge metadata at both levels", async () => {
    const { runner: evaluator } = runner();
    const suite = {
      ...minimalSuite(),
      judges: intendedJudges,
      judge: "suite metadata",
      cases: [{ id: "case", input: "actual", judges: intendedJudges, judge: "case metadata" }]
    };
    expect(parseEvalSuite(suite)).toBe(suite);
    const result = await evaluator.runSuite(suite);
    expect(result).toMatchObject({ passed: false, score: 0 });
    expect(result.caseResults[0]!.judgeResults).toHaveLength(2);
  });
});
