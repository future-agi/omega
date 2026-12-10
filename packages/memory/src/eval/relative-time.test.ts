import { describe, expect, it } from "vitest";

import {
  EVENT_TIME_ANNOTATION_PREFIX,
  MAX_RESOLUTIONS_PER_MEMORY,
  eventTimeAnnotationFor,
  parseCalendarDate,
  renderEventTimeAnnotation,
  resolveEventTimes
} from "./relative-time.js";
import { parseMemoryTimestamp } from "./chronology.js";
import { containsGuessLicence } from "./abstention-contract.js";
import { DEFAULT_EVENT_TIME_RESOLUTION, buildAnswerPrompt } from "./answering.js";

const LOCOMO = "9:26 am on 1 August, 2023";

describe("parseCalendarDate", () => {
  it("parses the three stamp formats this harness ingests", () => {
    expect(parseCalendarDate(LOCOMO)).toEqual({ year: 2023, month: 8, day: 1 });
    expect(parseCalendarDate("1:56 pm on 8 May, 2023")).toEqual({ year: 2023, month: 5, day: 8 });
    expect(parseCalendarDate("8 May 2023 1:56 pm")).toBeUndefined();
    expect(parseCalendarDate("2023/05/20 (Sat) 02:21")).toEqual({ year: 2023, month: 5, day: 20 });
    expect(parseCalendarDate("2023-05-20T02:21:00")).toEqual({ year: 2023, month: 5, day: 20 });
  });

  it("returns undefined rather than a guess", () => {
    expect(parseCalendarDate(undefined)).toBeUndefined();
    expect(parseCalendarDate("")).toBeUndefined();
    expect(parseCalendarDate("last Tuesday")).toBeUndefined();
    // The prefix-match defect `chronology.ts` records: `Maybe` must not resolve to May.
    expect(parseCalendarDate("1:56 pm on 8 Maybe, 2023")).toBeUndefined();
    expect(parseCalendarDate("13:56 pm on 8 May, 2023")).toBeUndefined();
    expect(parseCalendarDate("1:56 pm on 40 May, 2023")).toBeUndefined();
  });

  /**
   * The coupling that replaces sharing a helper. These two modules answer different questions — one
   * orders, one computes — but they must never disagree about whether a string IS a date, or a memory
   * could be ordered by a stamp this module then declines to read.
   */
  it("accepts and rejects exactly the strings chronology.ts does", () => {
    const fixtures = [
      "9:26 am on 1 August, 2023",
      "1:56 pm on 8 May, 2023",
      "12:09 am on 13 September, 2023",
      "2023/05/20 (Sat) 02:21",
      "2023/05/20",
      "2023-05-20T02:21:00",
      "2023-05-20",
      "",
      "last Tuesday",
      "1:56 pm on 8 Maybe, 2023",
      "13:56 pm on 8 May, 2023",
      "1:56 pm on 40 May, 2023",
      "1:70 pm on 8 May, 2023",
      "8 May 2023",
      "sometime in 2023"
    ];
    for (const fixture of fixtures) {
      expect([fixture, parseCalendarDate(fixture) !== undefined]).toEqual([
        fixture,
        parseMemoryTimestamp(fixture) !== undefined
      ]);
    }
  });
});

describe("resolveEventTimes — the phrases the taxonomy named", () => {
  it('resolves "two years ago" to a YEAR, from the memory that carries it', () => {
    // conv-48:q53, verbatim: `(9:26 am on 1 August, 2023) Jolene: I adopted her two years ago ...`
    const out = resolveEventTimes("I adopted her two years ago when I was feeling lonely.", LOCOMO);
    expect(out).toEqual([{ phrase: "two years ago", resolved: "2021", granularity: "year" }]);
  });

  it('resolves "next month" to a MONTH', () => {
    // conv-26:q6, gold "June 2023".
    const out = resolveEventTimes("We're thinking about going camping next month.", "1:14 pm on 25 May, 2023");
    expect(out).toEqual([{ phrase: "next month", resolved: "June 2023", granularity: "month" }]);
  });

  it('resolves "last year" to a YEAR and not to a day in it', () => {
    // conv-26:q26, gold "2022".
    const out = resolveEventTimes("This book I read last year reminds me to pursue my dreams.", "4:33 pm on 12 July, 2023");
    expect(out).toEqual([{ phrase: "last year", resolved: "2022", granularity: "year" }]);
  });

  it('resolves "Two weeks ago" to a DAY, across a month boundary', () => {
    // conv-48:q26, gold "Avalanche by Neal Stephenson" for a question that says "in January 2023".
    const out = resolveEventTimes('Two weeks ago I read "Avalanche" by Neal Stephenson in one sitting!', "9:48 am on 4 February, 2023");
    expect(out).toEqual([{ phrase: "Two weeks ago", resolved: "21 January 2023", granularity: "day" }]);
  });

  it('resolves "around 3 years ago" — the modifier is outside the match and the value is a year', () => {
    // conv-42:q2, gold "2019".
    const out = resolveEventTimes("I first watched it around 3 years ago.", "7:31 pm on 21 January, 2022");
    expect(out).toEqual([{ phrase: "3 years ago", resolved: "2019", granularity: "year" }]);
  });

  it('resolves the duration form "for two years now" as a START date', () => {
    // conv-48:q53's second evidence turn.
    const out = resolveEventTimes("It`s Susie! I've had her for two years now.", "3:09 pm on 15 September, 2023");
    expect(out).toEqual([{ phrase: "for two years now", resolved: "since 2021", granularity: "year" }]);
  });

  it('resolves "last week" as a WEEK SPAN, which is the shape LoCoMo\'s own gold takes', () => {
    const out = resolveEventTimes("Here's a recent self-portrait I made last week.", "3:31 pm on 23 August, 2023");
    expect(out).toEqual([
      { phrase: "last week", resolved: "the week before 23 August 2023", granularity: "week" }
    ]);
  });

  it("resolves yesterday, tomorrow, next year and the `back` form", () => {
    expect(resolveEventTimes("I pitched it to some producers yesterday.", "5:54 pm on 9 November, 2022")[0]).toEqual({
      phrase: "yesterday",
      resolved: "8 November 2022",
      granularity: "day"
    });
    expect(resolveEventTimes("The show opens tomorrow.", "5:54 pm on 31 December, 2022")[0]).toEqual({
      phrase: "tomorrow",
      resolved: "1 January 2023",
      granularity: "day"
    });
    expect(resolveEventTimes("I am moving next year.", LOCOMO)[0]?.resolved).toBe("2024");
    expect(resolveEventTimes("I quit three years back.", LOCOMO)[0]?.resolved).toBe("2020");
  });

  it("clamps the day when a month shift lands on a shorter month", () => {
    expect(resolveEventTimes("that was a month ago", "9:00 am on 31 March, 2023")[0]?.resolved).toBe("February 2023");
    // Leap-year day arithmetic goes through UTC, not through a local zone.
    expect(resolveEventTimes("that was 1 day ago", "9:00 am on 1 March, 2024")[0]?.resolved).toBe("29 February 2024");
  });

  it("finds every distinct phrase in one memory, in order, deduplicated, and bounded", () => {
    const out = resolveEventTimes(
      "I moved here two years ago, started the job last month, quit yesterday, and fly out tomorrow.",
      LOCOMO
    );
    expect(out.map((r) => r.phrase)).toEqual(["two years ago", "last month", "yesterday"]);
    expect(out.length).toBe(MAX_RESOLUTIONS_PER_MEMORY);
    const twice = resolveEventTimes("Last year I moved, and last year I also quit.", LOCOMO);
    expect(twice.map((r) => r.phrase)).toEqual(["Last year"]);
  });
});

describe("resolveEventTimes — what it refuses, which is the safety argument", () => {
  it("says nothing at all without a stamp it can parse", () => {
    expect(resolveEventTimes("I adopted her two years ago.", undefined)).toEqual([]);
    expect(resolveEventTimes("I adopted her two years ago.", "some time last spring")).toEqual([]);
    expect(eventTimeAnnotationFor("I adopted her two years ago.", "")).toBe("");
  });

  it("leaves alone every phrase whose anchor is NOT the stamp", () => {
    const cases = [
      "We met three years after college.",
      "The following summer we drove north.",
      "A couple of weeks ago I started.",
      "A few years ago I moved.",
      "Several months ago it changed.",
      "Some years ago it changed.",
      "We went camping last weekend.",
      "I had a quiet weekend after we went camping two weekends ago.",
      "He left after 3 years.",
      "It happened earlier this year.",
      "I will see her in two weeks.",
      "an hour ago I called",
      "It took two years to finish."
    ];
    for (const text of cases) {
      expect([text, resolveEventTimes(text, LOCOMO)]).toEqual([text, []]);
    }
  });

  it("never resolves finer than the phrase — the over-precision failure, pinned", () => {
    for (const [text, expected] of [
      ["that was last year", "2022"],
      ["that was two years ago", "2021"],
      ["that was last month", "July 2023"],
      ["that was two months ago", "June 2023"]
    ] as const) {
      const [only] = resolveEventTimes(text, LOCOMO);
      expect([text, only?.resolved]).toEqual([text, expected]);
      expect(only?.resolved).not.toMatch(/\d{1,2}\s+[A-Z]/);
    }
  });

  it("takes no question and no gold — the signature makes selective firing impossible", () => {
    expect(resolveEventTimes.length).toBe(2);
    expect(eventTimeAnnotationFor.length).toBe(2);
  });

  it("annotates a memory the same way whether or not it is evidence for anything", () => {
    const text = "We went camping last month.";
    expect(eventTimeAnnotationFor(text, LOCOMO)).toBe(eventTimeAnnotationFor(text, LOCOMO));
    expect(eventTimeAnnotationFor(text, LOCOMO)).toBe(' [dates: "last month" = July 2023]');
  });
});

describe("renderEventTimeAnnotation", () => {
  it("is empty when there is nothing to say, so an unannotatable prompt is byte-identical", () => {
    expect(renderEventTimeAnnotation([])).toBe("");
    expect(eventTimeAnnotationFor("No dates in this sentence.", LOCOMO)).toBe("");
  });

  it("renders an equation, joined with a semicolon", () => {
    expect(eventTimeAnnotationFor("I moved two years ago and quit last month.", LOCOMO)).toBe(
      ' [dates: "two years ago" = 2021; "last month" = July 2023]'
    );
    expect(eventTimeAnnotationFor("I moved two years ago.", LOCOMO).startsWith(EVENT_TIME_ANNOTATION_PREFIX)).toBe(true);
  });

  /**
   * The annotation is DATA, not an instruction, and this is the test that keeps it that way. It is
   * checked against the same forbidden-phrase list `abstention-contract.ts` applies to candidate
   * clauses: nothing this module can emit may license a guess.
   */
  it("emits no imperative and no phrase that licenses a guess", () => {
    const emitted = [
      eventTimeAnnotationFor("I moved two years ago and quit last month and fly out tomorrow.", LOCOMO),
      eventTimeAnnotationFor("I've had her for two years now.", LOCOMO),
      eventTimeAnnotationFor("Here's a self-portrait I made last week.", LOCOMO),
      eventTimeAnnotationFor("Camping next month.", LOCOMO)
    ];
    for (const annotation of emitted) {
      expect([annotation, containsGuessLicence(annotation)]).toEqual([annotation, undefined]);
      expect(annotation).not.toMatch(/\b(answer|say|use|treat|consider|note that|remember)\b/i);
    }
  });
});

/**
 * The wiring, and the three properties that make a before/after attributable to it.
 *
 * These live here rather than in `harness-os-memory-eval-chronology.test.ts` because the depth lane
 * owns `contextK` and that file is where its `buildAnswerPrompt` cases sit.
 */
describe("buildAnswerPrompt — event-time resolution", () => {
  const corpus = [
    { id: "D2:7", text: "Melanie: We're thinking about going camping next month.", timestamp: "1:14 pm on 25 May, 2023", kind: "episodic" as const },
    { id: "D16:6", text: "Jolene: I adopted her two years ago.", timestamp: "9:26 am on 1 August, 2023", kind: "episodic" as const },
    { id: "D9:3", text: "Caroline: Pottery is a good way to unwind.", timestamp: "2:31 pm on 17 September, 2023", kind: "episodic" as const }
  ];
  const question = { id: "q", text: "when?", goldAnswer: "x", questionType: "temporal" };
  const build = (eventTimeResolution?: "off" | "annotate" | "phrase-only") =>
    buildAnswerPrompt(question as never, ["D2:7", "D16:6", "D9:3"], corpus as never, {
      contextK: 10,
      ...(eventTimeResolution === undefined ? {} : { eventTimeResolution })
    }).prompt;

  it("ships OFF, and OFF is byte-identical to an unspecified option", () => {
    expect(DEFAULT_EVENT_TIME_RESOLUTION).toBe("off");
    expect(build()).toBe(build("off"));
    expect(build("off")).toContain("(1:14 pm on 25 May, 2023) Melanie: We're thinking about going camping next month.\n");
    expect(build("off")).not.toContain("[dates:");
  });

  it("changes ONLY the memory lines, and only the ones with a resolvable phrase", () => {
    const off = build("off").split("\n");
    const on = build("annotate").split("\n");
    expect(on.length).toBe(off.length);
    const changed = off.map((line, i) => [line, on[i]] as const).filter(([a, b]) => a !== b);
    expect(changed.map(([, b]) => b)).toEqual([
      '(1:14 pm on 25 May, 2023) Melanie: We\'re thinking about going camping next month. [dates: "next month" = June 2023]',
      '(9:26 am on 1 August, 2023) Jolene: I adopted her two years ago. [dates: "two years ago" = 2021]'
    ]);
    // The third memory carries no relative phrase and is untouched, so the intervention is not "more
    // text everywhere" — it is the arithmetic, where there is arithmetic to do.
    expect(on).toContain("(2:31 pm on 17 September, 2023) Caroline: Pottery is a good way to unwind.");
  });

  it("carries a CONTROL that adds the same bracket in the same places with the arithmetic removed", () => {
    const on = build("annotate").split("\n");
    const control = build("phrase-only").split("\n");
    const off = build("off").split("\n");
    const annotatedLines = (lines: readonly string[]) => lines.filter((l) => l.includes("[dates:")).length;
    expect(annotatedLines(control)).toBe(annotatedLines(on));
    expect(annotatedLines(off)).toBe(0);
    expect(control).toContain(
      '(9:26 am on 1 August, 2023) Jolene: I adopted her two years ago. [dates: "two years ago"]'
    );
    // The control must not carry a resolved value anywhere — that is the whole point of it.
    expect(control.join("\n")).not.toContain("2021");
    expect(control.join("\n")).not.toContain("June 2023");
  });

  it("never touches the instruction, the heading, the ordering or the question", () => {
    const off = build("off");
    const on = build("annotate");
    const head = (p: string) => p.slice(0, p.indexOf("Memories, oldest first:") + "Memories, oldest first:".length);
    const tail = (p: string) => p.slice(p.indexOf("\nQuestion: "));
    expect(head(on)).toBe(head(off));
    expect(tail(on)).toBe(tail(off));
    expect(
      buildAnswerPrompt(question as never, ["D2:7", "D16:6", "D9:3"], corpus as never, {
        contextK: 10,
        eventTimeResolution: "annotate"
      }).contextIds
    ).toEqual(
      buildAnswerPrompt(question as never, ["D2:7", "D16:6", "D9:3"], corpus as never, { contextK: 10 }).contextIds
    );
  });
});
