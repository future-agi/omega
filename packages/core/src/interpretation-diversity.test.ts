import { describe, it, expect } from "vitest";
import {
  OMEGA_INTERPRETATION_DIVERSITY_PROTOCOL,
  selectInterpretation,
  bindConstraintPrompt,
  buildInterpretationExtractionPrompt,
  interpretationsFromEnumeration,
  type Interpretation,
} from "./interpretation-diversity.js";

const READINGS: readonly Interpretation[] = [
  { ambiguity: "output format", directive: "emit JSON lines, one object per record" },
  { ambiguity: "output format", directive: "emit a single CSV table with a header row" },
  { ambiguity: "output format", directive: "emit a pretty-printed JSON array" },
];

describe("selectInterpretation — deterministic round-robin", () => {
  it("is deterministic: same trialIndex → same reading every call", () => {
    for (let t = 0; t < 10; t += 1) {
      const a = selectInterpretation({ interpretations: READINGS, trialIndex: t });
      const b = selectInterpretation({ interpretations: READINGS, trialIndex: t });
      expect(a).toEqual(b);
    }
  });

  it("picks a DISTINCT reading across trialIndex 0..n-1 (covers the hypothesis space)", () => {
    const picks = READINGS.map((_, t) => selectInterpretation({ interpretations: READINGS, trialIndex: t }).directive);
    const unique = new Set(picks);
    expect(unique.size).toBe(READINGS.length); // every reading chosen exactly once
    expect(picks).toEqual(READINGS.map((r) => r.directive)); // round-robin order: 0,1,2
  });

  it("WRAPS when trials exceed the number of readings", () => {
    const n = READINGS.length;
    for (let t = 0; t < n * 3; t += 1) {
      const chosen = selectInterpretation({ interpretations: READINGS, trialIndex: t });
      expect(chosen).toEqual(READINGS[t % n]);
    }
  });

  it("with a SINGLE interpretation always returns it", () => {
    const one: readonly Interpretation[] = [{ ambiguity: "x", directive: "the only way" }];
    for (let t = 0; t < 5; t += 1) {
      expect(selectInterpretation({ interpretations: one, trialIndex: t })).toEqual(one[0]);
    }
  });

  it("handles non-integer / negative trial indices defensively (floor + abs)", () => {
    expect(selectInterpretation({ interpretations: READINGS, trialIndex: 1.9 })).toEqual(READINGS[1]);
    expect(selectInterpretation({ interpretations: READINGS, trialIndex: -1 })).toEqual(READINGS[1]);
  });

  it("throws on an empty interpretation set (caller treats as: unambiguous, skip binding)", () => {
    expect(() => selectInterpretation({ interpretations: [], trialIndex: 0 })).toThrow();
  });
});

describe("bindConstraintPrompt", () => {
  it("renders a HARD BUILD CONSTRAINT block containing the chosen reading verbatim", () => {
    const chosen = selectInterpretation({ interpretations: READINGS, trialIndex: 1 });
    const block = bindConstraintPrompt(chosen);
    expect(block).toContain("HARD BUILD CONSTRAINT");
    expect(block).toContain(chosen.directive); // the chosen reading text, in full
    expect(block).toContain(chosen.ambiguity);
  });

  it("does not truncate a long directive", () => {
    const long = "do it this way ".repeat(40).trim();
    const block = bindConstraintPrompt({ ambiguity: "scope", directive: long });
    expect(block).toContain(long);
  });

  it("omits the ambiguity note when no ambiguity name is given", () => {
    const block = bindConstraintPrompt({ ambiguity: "", directive: "the directive" });
    expect(block).toContain("the directive");
    expect(block).not.toContain("the ambiguity:");
  });
});

describe("buildInterpretationExtractionPrompt — pure prompt builder", () => {
  it("embeds the instruction and asks for mutually-exclusive readings as JSON (no model call)", () => {
    const messages = buildInterpretationExtractionPrompt("Parse the log and summarize errors.");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    expect(messages[0]?.content).toContain("Parse the log and summarize errors.");
    expect(messages[0]?.content).toContain("MUTUALLY-EXCLUSIVE");
    expect(messages[0]?.content).toContain("ONLY JSON");
  });
});

describe("interpretationsFromEnumeration — pure mapper", () => {
  it("pairs each directive with the shared ambiguity name", () => {
    const out = interpretationsFromEnumeration("output format", ["way A", "way B"]);
    expect(out).toEqual([
      { ambiguity: "output format", directive: "way A" },
      { ambiguity: "output format", directive: "way B" },
    ]);
  });

  it("trims and drops blank directives", () => {
    const out = interpretationsFromEnumeration(" fmt ", ["  way A  ", "", "   ", "way B"]);
    expect(out).toEqual([
      { ambiguity: "fmt", directive: "way A" },
      { ambiguity: "fmt", directive: "way B" },
    ]);
  });

  it("returns [] when ambiguity is 'none' (treat as unambiguous)", () => {
    expect(interpretationsFromEnumeration("none", ["a", "b"])).toEqual([]);
    expect(interpretationsFromEnumeration("None", ["a", "b"])).toEqual([]);
  });

  it("returns [] when fewer than 2 distinct readings remain", () => {
    expect(interpretationsFromEnumeration("fmt", ["only one"])).toEqual([]);
    expect(interpretationsFromEnumeration("fmt", ["one", "  "])).toEqual([]);
  });

  it("feeds end-to-end into selectInterpretation", () => {
    const readings = interpretationsFromEnumeration("fmt", ["A", "B", "C"]);
    const picks = readings.map((_, t) => selectInterpretation({ interpretations: readings, trialIndex: t }).directive);
    expect(picks).toEqual(["A", "B", "C"]);
  });
});

describe("protocol id", () => {
  it("is exported and stable", () => {
    expect(OMEGA_INTERPRETATION_DIVERSITY_PROTOCOL).toBe("omega-interpretation-diversity/v0");
  });
});
