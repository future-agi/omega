// A JSON text's problem, in plain words at its line (json-problem.ts): the input box says it while a person types.
import { describe, expect, it } from "vitest";
import { jsonProblem, jsonProblemWords, lineRange } from "./json-problem.js";

describe("jsonProblem", () => {
  it("has nothing to say about JSON that parses, or about a box with nothing in it yet", () => {
    for (const ok of ['{"topic": "refunds", "depth": 2}', "[1, 2, 3]", '"a sentence"', "42", "true", "null", '{\n  "a": [ {"b": null} ]\n}', "  {}  "]) {
      expect(jsonProblem(ok), ok).toBeUndefined();
    }
    expect(jsonProblem("")).toBeUndefined();
    expect(jsonProblem("  \n ")).toBeUndefined();
  });

  it("names the line a value is missing on", () => {
    const problem = jsonProblem('{\n  "topic": "refunds",\n  "depth": \n}');
    expect(problem).toEqual({ line: 4, message: "a value is missing after the colon", unfinished: false });
    expect(jsonProblemWords(problem!)).toBe("Line 4: a value is missing after the colon.");
  });

  it("says what to do for the mistakes people make most", () => {
    expect(jsonProblem('{"a": 1,}')).toMatchObject({ line: 1, message: "remove the comma before }", unfinished: false });
    expect(jsonProblem("[1, 2,]")).toMatchObject({ line: 1, message: "remove the comma before ]" });
    expect(jsonProblem("{'a': 1}")?.message).toContain("double quotes");
    expect(jsonProblem("{topic: 1}")?.message).toContain("name in double quotes");
    expect(jsonProblem('{"a": hello}')?.message).toContain("“hello” is not a value");
    expect(jsonProblem('{"a" 1}')?.message).toContain("colon is missing after the name");
    expect(jsonProblem('{"a": 1 "b": 2}')?.message).toContain("comma or a closing }");
    expect(jsonProblem('{"a": 1} extra')?.message).toContain("extra text after the JSON ends");
  });

  it("points at the line where something was opened and never closed, and where text is left unfinished", () => {
    expect(jsonProblem('{\n  "a": [1, 2\n')).toMatchObject({ line: 2, message: "the [ opened here is never closed: add a ] at the end", unfinished: true });
    expect(jsonProblem('{\n  "a": 1\n')).toMatchObject({ line: 1, message: "the { opened here is never closed: add a } at the end", unfinished: true });
    expect(jsonProblem('{\n  "a": "unfinished\n}')).toMatchObject({ line: 2, message: "this text is missing its closing double quote" });
  });

  it("never throws, and calls only text that does not parse a problem (agrees with JSON.parse)", () => {
    const samples = ["{", "}", "[", "]", ",", ":", '{"a":', '{"a":1,', '"', "'", "tru", "-", "1.", ".5", "01", '{"a":1}}', "[[]", "nul", "\\", '"\\x"', "{}{}"];
    for (const sample of samples) {
      let parses = true;
      try { JSON.parse(sample); } catch { parses = false; }
      expect(jsonProblem(sample) === undefined, sample).toBe(parses);
    }
  });
});

describe("jsonProblem: unfinished", () => {
  it("marks text that only stops early (still being typed) apart from a mistake in the middle", () => {
    for (const typing of ['{"question": ', "[", "tr", "-", "4.", '{"a": 1,', '{"a": "half', '{"a"', '{"a": [1, 2']) {
      const problem = jsonProblem(typing);
      expect(problem === undefined || problem.unfinished, typing).toBe(true);
    }
    for (const wrong of ['{"a": 1,}', '{"a": hello}', '{\n "a":\n}', "{'a': 1}", '{"a" 1}', '{"a": 1} x']) {
      expect(jsonProblem(wrong)?.unfinished, wrong).toBe(false);
    }
  });
});

describe("lineRange", () => {
  it("is the span of one line without its break; past the last line, the end of the text", () => {
    const text = "{\n  \"a\": 1,\n  \"b\":\n}";
    expect(text.slice(lineRange(text, 1).start, lineRange(text, 1).end)).toBe("{");
    expect(text.slice(lineRange(text, 3).start, lineRange(text, 3).end)).toBe('  "b":');
    expect(text.slice(lineRange(text, 4).start, lineRange(text, 4).end)).toBe("}");
    expect(lineRange(text, 9)).toEqual({ start: text.length, end: text.length });
  });
});
