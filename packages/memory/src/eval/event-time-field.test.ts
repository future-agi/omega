import { describe, expect, it } from "vitest";
import { buildAnswerPrompt, type AnswerContextOptions, type EventTimeResolution } from "./answering.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

// Deterministic formatting fixtures, not a provider run or an accuracy claim.
// Exercise the existing public seam so a missing field implementation fails on
// prompt bytes, not an import of a renderer that does not exist on base.
const STAMP = "9:26 am on 1 August, 2023";
const SOURCE = "Ravi: Two years ago I moved, last month I joined, and yesterday I unpacked.";
const item: MemoryEvalCorpusItem = { id: "m1", sessionId: "s1", text: SOURCE, timestamp: STAMP };
const question: MemoryEvalQuestion = {
  id: "q1",
  text: "When did Ravi move?",
  goldAnswer: "unused",
  questionType: "temporal",
  evidenceIds: ["m1"]
};
const INSTRUCTION = "Use only these memories.\n";
const REFERENCE_DATE = "2040-01-01";

function options(resolution?: EventTimeResolution): AnswerContextOptions {
  return {
    contextK: 10,
    instruction: INSTRUCTION,
    referenceDate: REFERENCE_DATE,
    ...(resolution === undefined ? {} : { eventTimeResolution: resolution })
  };
}

function withLayout(value: unknown, resolution?: EventTimeResolution): AnswerContextOptions {
  // The assertion permits malformed runtime controls and remains runnable before
  // eventTimeLayout is added to AnswerContextOptions.
  return { ...options(resolution), eventTimeLayout: value } as AnswerContextOptions;
}

function build(opts: AnswerContextOptions, items: readonly MemoryEvalCorpusItem[] = [item]) {
  return buildAnswerPrompt(question, items.map((memory) => memory.id), items, opts);
}

function expectedPrompt(lines: readonly string[], chronological = true): string {
  return [
    INSTRUCTION,
    `Today's date for this question is ${REFERENCE_DATE}. Ground all relative time to it.`,
    "",
    chronological ? "Memories, oldest first:" : "Memories:",
    ...lines,
    "",
    `Question: ${question.text}`,
    "",
    "Answer:"
  ].join("\n");
}

const PLAIN_LINE = `(${STAMP}) ${SOURCE}`;
const INLINE_ANNOTATED_LINE = `${PLAIN_LINE} [dates: "Two years ago" = 2021; "last month" = July 2023; "yesterday" = 31 July 2023]`;
const INLINE_PHRASE_LINE = `${PLAIN_LINE} [dates: "Two years ago"; "last month"; "yesterday"]`;
const FIELD_LINE = `(${STAMP}) event-time: 2021; July 2023; 31 July 2023 | ${SOURCE}`;
const PHRASE_FIELD_LINE = `(${STAMP}) event-time: "Two years ago"; "last month"; "yesterday" | ${SOURCE}`;

const LEGACY_CASES = [
  [undefined, PLAIN_LINE],
  ["off", PLAIN_LINE],
  ["annotate", INLINE_ANNOTATED_LINE],
  ["phrase-only", INLINE_PHRASE_LINE]
] as const;

describe("buildAnswerPrompt — separate event-time field", () => {
  it("FIELD_OMITTED_KEEPS_INLINE_BYTES", () => {
    let getterReads = 0;
    const getter = () => {
      getterReads += 1;
      throw new Error("eventTimeLayout accessors must never run");
    };
    for (const [resolution, line] of LEGACY_CASES) {
      const expected = {
        prompt: expectedPrompt([line]),
        contextIds: ["m1"],
        contextK: 10,
        finalAnswerLine: false
      };
      expect(build(options(resolution))).toEqual(expected);
      for (const layout of ["inline", undefined, null, "", "FIELD", " field ", "other", true, false, 0, 1, {}, [], ["field"], Object("field")]) {
        expect(build(withLayout(layout, resolution))).toEqual(expected);
      }

      const inherited = Object.assign(Object.create({ eventTimeLayout: "field" }), options(resolution));
      expect(build(inherited)).toEqual(expected);
      const inheritedGetter = Object.create(null);
      Object.defineProperty(inheritedGetter, "eventTimeLayout", { get: getter, configurable: true });
      expect(build(Object.assign(Object.create(inheritedGetter), options(resolution)))).toEqual(expected);
      for (const enumerable of [false, true]) {
        const accessor = options(resolution);
        Object.defineProperty(accessor, "eventTimeLayout", { get: getter, enumerable, configurable: true });
        expect(build(accessor)).toEqual(expected);
      }

      // Neither prototype data nor prototype accessors may silently opt in.
      // Restore the exact prior descriptor even if building/asserting throws.
      const previous = Object.getOwnPropertyDescriptor(Object.prototype, "eventTimeLayout");
      try {
        Object.defineProperty(Object.prototype, "eventTimeLayout", {
          value: "field", writable: true, configurable: true
        });
        expect(build(options(resolution))).toEqual(expected);
        Object.defineProperty(Object.prototype, "eventTimeLayout", { get: getter, configurable: true });
        expect(build(options(resolution))).toEqual(expected);
      } finally {
        if (previous === undefined) Reflect.deleteProperty(Object.prototype, "eventTimeLayout");
        else Object.defineProperty(Object.prototype, "eventTimeLayout", previous);
      }

      // Layout alone cannot enable resolution, either explicitly off or omitted.
      if (resolution === undefined || resolution === "off") {
        expect(build(withLayout("field", resolution))).toEqual(expected);
      }
    }
    expect(getterReads).toBe(0);
  });

  it("FIELD_RENDERS_SEPARATE_FIELD", () => {
    const note: MemoryEvalCorpusItem = {
      id: "note", sessionId: "s0", timestamp: "2023-07-01", text: "Ravi: I like the new apartment."
    };
    const outsideBudget: MemoryEvalCorpusItem = {
      id: "excluded", sessionId: "s2", timestamp: "2020-01-01", text: "Ravi: I flew yesterday."
    };
    // Rank selection happens before chronological display. Layout must not alter
    // either, the budget, the instruction, the reference date, or the question.
    const corpus = [item, note, outsideBudget];
    const off = build({ ...options("off"), contextK: 2 }, corpus);
    const field = build({ ...withLayout("field", "annotate"), contextK: 2 }, corpus);
    expect(field).toEqual({
      ...off,
      prompt: expectedPrompt(["(2023-07-01) Ravi: I like the new apartment.", FIELD_LINE])
    });
    expect(field.contextIds).toEqual(["note", "m1"]);
    expect(field.contextK).toBe(2);
    expect(field.prompt).not.toContain("[dates:");
    expect(field.prompt).not.toContain("2019");
    expect(build({ ...withLayout("field", "off"), contextK: 2 }, corpus)).toEqual(off);
  });

  it("FIELD_PRESERVES_GRANULARITY", () => {
    // Literal values, not expectations derived by calling the resolver under test.
    // The unrelated question date above must never supply the arithmetic anchor.
    const cases = [
      ["2023-08-01", "I moved last year.", "2022"],
      ["2023-08-01", "I moved two years ago.", "2021"],
      ["2023-08-01", "I moved last month.", "July 2023"],
      ["2025-01-08", "I moved last month.", "December 2024"],
      ["2024-03-01", "I moved yesterday.", "29 February 2024"],
      ["2023-08-01", "I moved two days ago.", "30 July 2023"],
      ["2023-08-01", "I moved last week.", "the week before 1 August 2023"],
      ["2023-08-01", "I have lived here for two years now.", "since 2021"]
    ] as const;
    for (const [timestamp, text, resolved] of cases) {
      const memory = { ...item, timestamp, text };
      expect(build(withLayout("field", "annotate"), [memory]).prompt, text).toBe(
        expectedPrompt([`(${timestamp}) event-time: ${resolved} | ${text}`])
      );
    }
  });

  it("FIELD_UNRESOLVED_LINE_UNCHANGED", () => {
    const texts = [
      "Ravi: Pottery is a good way to unwind.",
      "Ravi: We went camping last weekend.",
      "Ravi: I will see her in two weeks.",
      "Ravi: A couple of weeks ago I started.",
      "Ravi: A few years ago I moved.",
      "Ravi: Several months ago it changed.",
      "Ravi: Some years ago it changed.",
      "Ravi: We met three years after college.",
      "Ravi: The following summer we drove north."
    ];
    for (const text of texts) {
      const memory = { ...item, text };
      const expected = expectedPrompt([`(${STAMP}) ${text}`]);
      for (const resolution of ["annotate", "phrase-only", "off"] as const) {
        const field = build(withLayout("field", resolution), [memory]);
        expect(field.prompt, text).toBe(expected);
        expect(field).toEqual(build(options(resolution), [memory]));
      }
    }

    // Even resolvable words get no field without a usable source stamp. The
    // supplied reference date cannot rescue an absent, empty, or unknown stamp.
    for (const timestamp of [undefined, "", "not a date"]) {
      const memory: MemoryEvalCorpusItem = {
        id: "m1", sessionId: "s1", text: SOURCE,
        ...(timestamp === undefined ? {} : { timestamp })
      };
      const line = timestamp === undefined ? SOURCE : `(${timestamp}) ${SOURCE}`;
      for (const resolution of ["annotate", "phrase-only"] as const) {
        const field = build(withLayout("field", resolution), [memory]);
        expect(field.prompt).toBe(expectedPrompt([line], false));
        expect(field).toEqual(build(options(resolution), [memory]));
      }
    }
    expect(build(withLayout("field", "annotate"), [])).toEqual(build(options("annotate"), []));
  });

  it("FIELD_PHRASE_ONLY_CONTROL", () => {
    const annotated = build(withLayout("field", "annotate"));
    const control = build(withLayout("field", "phrase-only"));
    expect(annotated.prompt).toBe(expectedPrompt([FIELD_LINE]));
    expect(control).toEqual({ ...annotated, prompt: expectedPrompt([PHRASE_FIELD_LINE]) });
    expect(control.prompt).not.toContain("2021");
    expect(control.prompt).not.toContain("July 2023");
    expect(control.prompt).not.toContain("[dates:");
    expect(control.prompt).not.toContain(" = ");
    // The quoted phrase control retains its old bracket when layout is omitted.
    expect(build(options("phrase-only")).prompt).toBe(expectedPrompt([INLINE_PHRASE_LINE]));
  });
});
