import { describe, expect, it } from "vitest";
import {
  chronologicalInversions,
  orderChronologically,
  parseMemoryTimestamp
} from "./harness-os-memory-eval.js";
import { buildAnswerPrompt } from "./harness-os-memory-eval.js";

/**
 * The defect this suite pins, in one case: the ten memories LoCoMo actually handed the answerer for
 * `conv-26:q0`, in the order the shipped code rendered them. Every stamp is verbatim from
 * `locomo10.json`, and the recorded prompt for that question labelled this list "Memories, oldest
 * first:". It is sorted by clock time.
 */
const CONV26_Q0: readonly { readonly id: string; readonly timestamp: string }[] = [
  { id: "D5:1", timestamp: "1:36 pm on 3 July, 2023" },
  { id: "D8:23", timestamp: "1:51 pm on 15 July, 2023" },
  { id: "D1:3", timestamp: "1:56 pm on 8 May, 2023" },
  { id: "D1:7", timestamp: "1:56 pm on 8 May, 2023" },
  { id: "D17:17", timestamp: "10:31 am on 13 October, 2023" },
  { id: "D17:23", timestamp: "10:31 am on 13 October, 2023" },
  { id: "D11:4", timestamp: "2:24 pm on 14 August, 2023" },
  { id: "D15:5", timestamp: "3:19 pm on 28 August, 2023" },
  { id: "D7:1", timestamp: "4:33 pm on 12 July, 2023" },
  { id: "D10:3", timestamp: "8:56 pm on 20 July, 2023" }
];

describe("parseMemoryTimestamp", () => {
  it("sorts on the DATE, where the shipped string compare sorted on the clock", () => {
    // Verbatim from the recorded conv-26:q0 context: the shipped order rendered July before May.
    const july = parseMemoryTimestamp("1:36 pm on 3 July, 2023") as number;
    const may = parseMemoryTimestamp("1:56 pm on 8 May, 2023") as number;
    expect(july).toBeTypeOf("number");
    expect(may).toBeTypeOf("number");
    // The string compare puts the July memory first because "1:36" sorts before "1:56".
    expect("1:36 pm on 3 July, 2023".localeCompare("1:56 pm on 8 May, 2023")).toBeLessThan(0);
    // Chronologically it is the other way round, and that is the whole defect.
    expect(may).toBeLessThan(july);
  });

  it("orders am before pm on the same day, and noon/midnight correctly", () => {
    const midnight = parseMemoryTimestamp("12:00 am on 1 May, 2023") as number;
    const morning = parseMemoryTimestamp("1:00 am on 1 May, 2023") as number;
    const noon = parseMemoryTimestamp("12:00 pm on 1 May, 2023") as number;
    const evening = parseMemoryTimestamp("11:59 pm on 1 May, 2023") as number;
    expect(midnight).toBeLessThan(morning);
    expect(morning).toBeLessThan(noon);
    expect(noon).toBeLessThan(evening);
  });

  it("parses LongMemEval's slashed stamp and ISO 8601", () => {
    const a = parseMemoryTimestamp("2023/05/20 (Sat) 02:21") as number;
    const b = parseMemoryTimestamp("2023/05/20 (Sat) 15:03") as number;
    expect(a).toBeLessThan(b);
    const iso = parseMemoryTimestamp("2023-05-20T02:21:00Z") as number;
    const isoLater = parseMemoryTimestamp("2023-05-21") as number;
    expect(iso).toBeLessThan(isoLater);
  });

  it("returns undefined rather than a guess on a format it has not seen", () => {
    expect(parseMemoryTimestamp(undefined)).toBeUndefined();
    expect(parseMemoryTimestamp("")).toBeUndefined();
    expect(parseMemoryTimestamp("last Tuesday")).toBeUndefined();
    expect(parseMemoryTimestamp("session 4")).toBeUndefined();
    // A month name that is not a month must not resolve to January by prefix accident.
    expect(parseMemoryTimestamp("1:00 pm on 8 Maybe, 2023")).toBeUndefined();
    // Out-of-range fields are rejected instead of wrapping into a neighbouring day.
    expect(parseMemoryTimestamp("13:00 pm on 8 May, 2023")).toBeUndefined();
    expect(parseMemoryTimestamp("2023-05-45")).toBeUndefined();
  });

  it("does not depend on Date.parse for the non-ISO forms", () => {
    // `Date.parse` is implementation-defined here; this asserts we do not consult it.
    expect(Number.isNaN(Date.parse("1:56 pm on 8 May, 2023"))).toBe(true);
    expect(parseMemoryTimestamp("1:56 pm on 8 May, 2023")).toBeTypeOf("number");
  });
});

describe("orderChronologically", () => {
  it("puts the recorded conv-26:q0 context into real date order", () => {
    const { items, chronological } = orderChronologically(CONV26_Q0);
    expect(chronological).toBe(true);
    expect(items.map((i) => i.id)).toEqual([
      "D1:3",
      "D1:7",
      "D5:1",
      "D7:1",
      "D8:23",
      "D10:3",
      "D11:4",
      "D15:5",
      "D17:17",
      "D17:23"
    ]);
  });

  it("is STABLE on equal stamps, so two runs of one retrieval render identically", () => {
    const sameStamp = [
      { id: "b", timestamp: "1:56 pm on 8 May, 2023" },
      { id: "a", timestamp: "1:56 pm on 8 May, 2023" },
      { id: "c", timestamp: "1:56 pm on 8 May, 2023" }
    ];
    expect(orderChronologically(sameStamp).items.map((i) => i.id)).toEqual(["b", "a", "c"]);
  });

  it("refuses the chronological claim when ONE stamp of ten does not parse, and falls back exactly", () => {
    const mixed = [...CONV26_Q0.slice(0, 9), { id: "X", timestamp: "some time last year" }];
    const { items, chronological } = orderChronologically(mixed);
    expect(chronological).toBe(false);
    // The fallback must be byte-for-byte the ordering shipped before this module existed.
    const legacy = [...mixed].sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));
    expect(items.map((i) => i.id)).toEqual(legacy.map((i) => i.id));
  });

  it("treats a missing timestamp as unparseable rather than as the epoch", () => {
    const { chronological } = orderChronologically([
      { id: "a", timestamp: "1:56 pm on 8 May, 2023" },
      { id: "b" } as { id: string; timestamp?: string }
    ]);
    expect(chronological).toBe(false);
  });

  it("calls an empty list chronological, because there is nothing to misorder", () => {
    expect(orderChronologically([]).chronological).toBe(true);
  });
});

describe("chronologicalInversions", () => {
  it("counts the pairs the shipped order got backwards on conv-26:q0", () => {
    // 45 pairs in a 10-item list; 17 of them are backwards. This is the measurement that found the
    // defect, and the count was verified independently before it was pinned here.
    expect(chronologicalInversions(CONV26_Q0)).toBe(17);
  });

  it("is 0 on a correctly ordered list and undefined when it cannot know", () => {
    expect(chronologicalInversions(orderChronologically(CONV26_Q0).items)).toBe(0);
    expect(chronologicalInversions([{ id: "a", timestamp: "whenever" }])).toBeUndefined();
  });
});

describe("buildAnswerPrompt renders a heading it can support", () => {
  const corpus = CONV26_Q0.map((item) => ({
    id: item.id,
    text: `turn ${item.id}`,
    timestamp: item.timestamp,
    kind: "episodic" as const
  }));
  const question = { id: "q", text: "when?", goldAnswer: "x", questionType: "temporal" };

  it("emits the memories oldest first, and says so", () => {
    const built = buildAnswerPrompt(
      question as never,
      CONV26_Q0.map((i) => i.id),
      corpus as never,
      { contextK: 10 }
    );
    expect(built.prompt).toContain("Memories, oldest first:");
    expect(built.contextIds[0]).toBe("D1:3");
    expect(built.contextIds[built.contextIds.length - 1]).toBe("D17:23");
    // The prompt body must be in the same order as the reported contextIds; the census probe's whole
    // evidence partition reads contextIds and assumes it describes the prompt.
    const body = built.prompt.slice(built.prompt.indexOf("Memories, oldest first:"));
    const positions = built.contextIds.map((id) => body.indexOf(`turn ${id}`));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("reproduces the shipped-before ordering under the legacy control, byte for byte", () => {
    const built = buildAnswerPrompt(
      question as never,
      CONV26_Q0.map((i) => i.id),
      corpus as never,
      { contextK: 10, ordering: "legacy-string-compare" }
    );
    const legacy = [...CONV26_Q0].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    expect(built.contextIds).toEqual(legacy.map((i) => i.id));
    // And it must NOT claim to be a timeline, because it is not one.
    expect(built.prompt).toContain("Memories:");
    expect(built.prompt).not.toContain("oldest first");
    // The two arms differ in ORDER and in nothing else — the pairing invariant the arm asserts.
    const fixed = buildAnswerPrompt(question as never, CONV26_Q0.map((i) => i.id), corpus as never, {
      contextK: 10
    });
    expect([...built.contextIds].sort()).toEqual([...fixed.contextIds].sort());
    expect(built.contextIds).not.toEqual(fixed.contextIds);
  });

  it("drops the 'oldest first' claim when the stamps cannot support it", () => {
    const murky = corpus.map((item, index) =>
      index === 0 ? { ...item, timestamp: "some time last year" } : item
    );
    const built = buildAnswerPrompt(
      question as never,
      CONV26_Q0.map((i) => i.id),
      murky as never,
      { contextK: 10 }
    );
    expect(built.prompt).toContain("Memories:");
    expect(built.prompt).not.toContain("oldest first");
  });
});
