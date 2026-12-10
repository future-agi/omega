/**
 * The typed resolution law, tested law by law — and the guards tested harder than the wins.
 *
 * Fixtures here are DEVELOPMENT fixtures, deliberately disjoint from
 * `testdata/preference-conflict-gold.json`: the gold set is a registered measurement and a suite
 * that rehearsed its items would make that measurement a fixture.
 */
import { describe, expect, it } from "vitest";
import {
  ACTR_DECAY,
  DISPOSITION_QUERY_SHAPE,
  SLOT_ASSERTION_TOKEN_BOUND,
  TYPED_CONFLICT_SELECTION_RULE_2026_08_08,
  TYPED_RESOLUTION_RULE,
  actrBaseLevelActivation,
  applyTypedResolutionBeforeRefusal,
  classifyFact,
  parseStampExtended,
  properNounStems,
  AS_OF_GATE_WITHDRAWN,
  questionAsOfBound,
  resolveTypedConflicts,
  type TypedFact
} from "./typed-resolution.js";
import { parseMemoryTimestamp } from "./chronology.js";
import { porterStem } from "./porter-stemmer.js";

const fact = (id: string, text: string, timestamp?: string, kind?: TypedFact["kind"]): TypedFact =>
  ({ id, text, ...(timestamp !== undefined ? { timestamp } : {}), ...(kind !== undefined ? { kind } : {}) });

describe("parseStampExtended", () => {
  it("parses HaluMem's month-first stamp, which chronology.ts does not", () => {
    expect(parseMemoryTimestamp("Jan 30, 2028, 22:00:57")).toBeUndefined();
    expect(parseStampExtended("Jan 30, 2028, 22:00:57")).toBeDefined();
  });

  it("stays in parseMemoryTimestamp's key space: one instant, two formats, one key", () => {
    expect(parseStampExtended("Jan 30, 2028, 22:00:57")).toBe(parseMemoryTimestamp("2028-01-30T22:00:57"));
    expect(parseStampExtended("January 5, 2027")).toBe(parseMemoryTimestamp("2027-01-05"));
  });

  it("delegates every already-supported format unchanged", () => {
    for (const stamp of ["1:56 pm on 8 May, 2023", "2023/05/20 (Sat) 02:21", "2026-08-08"]) {
      expect(parseStampExtended(stamp)).toBe(parseMemoryTimestamp(stamp));
    }
  });

  it("refuses to guess: bad month, bad day, bad time, garbage", () => {
    for (const bad of ["Mob 30, 2028, 22:00:57", "Jan 32, 2028", "Jan 30, 2028, 25:00", "soon", ""]) {
      expect(parseStampExtended(bad)).toBeUndefined();
    }
  });
});

describe("actrBaseLevelActivation", () => {
  it("is ln Σ age^(−d): a worked value", () => {
    // ages 1 and 4 days at d = 0.5: ln(1 + 0.5) = ln 1.5
    expect(actrBaseLevelActivation([1, 4])).toBeCloseTo(Math.log(1.5), 10);
    expect(ACTR_DECAY).toBe(0.5);
  });

  it("floors ages at one day, so 'now' is a vote and not a veto", () => {
    expect(actrBaseLevelActivation([0])).toBeCloseTo(0, 10);
  });

  it("many old observations can outweigh one new one — the owner's 'most votes' case", () => {
    expect(actrBaseLevelActivation([40, 41, 42, 43, 44])).toBeGreaterThan(actrBaseLevelActivation([2]));
  });

  it("recent clusters outweigh larger, much older ones — taste drift", () => {
    expect(actrBaseLevelActivation([2, 3, 5, 8, 11])).toBeGreaterThan(
      actrBaseLevelActivation([300, 310, 320, 330, 340, 350, 360, 370])
    );
  });
});

describe("classifyFact", () => {
  it("kind wins over shape, and each kind maps to its class", () => {
    expect(classifyFact(fact("a", "I love pizza", undefined, "preference"))).toBe("preference");
    expect(classifyFact(fact("b", "went to the dentist", undefined, "episodic"))).toBe("episodic");
    expect(classifyFact(fact("c", "the API limit is 90", undefined, "semantic"))).toBe("fact");
    expect(classifyFact(fact("d", "currently drafting the memo", undefined, "working"))).toBe("state");
  });

  it("falls back to declared shape lexicons when kind is absent", () => {
    expect(classifyFact(fact("a", "my favorite dessert is tiramisu"))).toBe("preference");
    expect(classifyFact(fact("b", "visited the museum with Ana"))).toBe("episodic");
    expect(classifyFact(fact("c", "Sam works at Northwind"))).toBe("state");
  });

  it("defaults an unshaped slot assertion to fact, and two lexicon hits to unknown", () => {
    expect(classifyFact(fact("a", "the deploy window is Thursday"))).toBe("fact");
    expect(classifyFact(fact("b", "I loved visiting the coast"))).toBe("mixed-or-unknown");
  });
});

describe("resolveTypedConflicts — the fact/state law", () => {
  const older = fact("f1", "the team standup time is 9am daily", "2026-01-10", "semantic");
  const newer = fact("f2", "the team standup time is 11am daily", "2026-03-02", "semantic");

  it("latest valid wins and the superseded state is cited", () => {
    const outcome = resolveTypedConflicts("What time is the team standup?", [older, newer]);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind === "resolve") {
      expect(outcome.law).toBe("latest-valid");
      expect(outcome.currentId).toBe("f2");
      expect(outcome.supersededId).toBe("f1");
      expect(outcome.answer).toContain(newer.text);
      expect(outcome.answer).toContain(older.text);
      expect(outcome.answer).toContain("superseded");
    }
  });

  it("is order-independent", () => {
    const a = resolveTypedConflicts("What time is the team standup?", [older, newer]);
    const b = resolveTypedConflicts("What time is the team standup?", [newer, older]);
    expect(a).toEqual(b);
  });

  it("declines undated states — the refusal stands", () => {
    const outcome = resolveTypedConflicts("What time is the team standup?", [
      fact("f1", "the team standup time is 9am daily", undefined, "semantic"),
      newer
    ]);
    expect(outcome).toEqual({ kind: "stand", reason: "unorderable" });
  });

  it("declines same-instant states", () => {
    const outcome = resolveTypedConflicts("What time is the team standup?", [
      fact("f1", "the team standup time is 9am daily", "2026-03-02", "semantic"),
      fact("f2", "the team standup time is 11am daily", "2026-03-02", "semantic")
    ]);
    expect(outcome).toEqual({ kind: "stand", reason: "unorderable" });
  });

  it("orders across formats: a HaluMem stamp against an ISO stamp", () => {
    const outcome = resolveTypedConflicts("What time is the team standup?", [
      fact("f1", "the team standup time is 9am daily", "Mar 2, 2026, 09:00:00", "semantic"),
      fact("f2", "the team standup time is 11am daily", "2026-01-10", "semantic")
    ]);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind === "resolve") {
      expect(outcome.currentId).toBe("f1");
    }
  });
});

describe("resolveTypedConflicts — the preference law", () => {
  const pizza = (id: string, stamp: string) =>
    fact(id, "my favorite food is pizza", stamp, "preference");
  const sushi = (id: string, stamp: string) =>
    fact(id, "my favorite food is sushi", stamp, "preference");

  it("taste drift: a recent cluster outweighs an older, larger one — nothing deleted, both cited", () => {
    const outcome = resolveTypedConflicts("What is my favorite food?", [
      pizza("p1", "2025-01-05"), pizza("p2", "2025-02-01"), pizza("p3", "2025-03-10"),
      pizza("p4", "2025-04-02"), pizza("p5", "2025-05-01"), pizza("p6", "2025-06-01"),
      sushi("s1", "2026-07-20"), sushi("s2", "2026-07-28"), sushi("s3", "2026-08-01")
    ]);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind === "resolve") {
      expect(outcome.law).toBe("weight-of-evidence");
      expect(outcome.winnerIds).toEqual(["s1", "s2", "s3"]);
      expect(outcome.answer).toContain("shifted");
      expect(outcome.answer).toContain("sushi");
      expect(outcome.answer).toContain("pizza");
      expect(outcome.answer).toContain("3 observations vs 6");
    }
  });

  it("most votes: repeated older evidence outweighs a single newer observation — NOT latest-wins", () => {
    // Ages from the in-set clock (2026-08-06): pizza 16/12/9/6/4 days -> Σ age^-.5 = 1.78, ln = .577;
    // sushi floors at 1 day -> ln 1 = 0. Five votes beat one strictly newer one.
    const outcome = resolveTypedConflicts("What is my favorite food?", [
      pizza("p1", "2026-07-21"), pizza("p2", "2026-07-25"), pizza("p3", "2026-07-28"),
      pizza("p4", "2026-07-31"), pizza("p5", "2026-08-02"),
      sushi("s1", "2026-08-06")
    ]);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind === "resolve") {
      expect(outcome.winnerIds).toEqual(["p1", "p2", "p3", "p4", "p5"]);
      expect(outcome.answer).toContain("despite the newer");
    }
  });

  it("balanced evidence stands — the refusal is kept, honestly", () => {
    const outcome = resolveTypedConflicts("What is my favorite food?", [
      pizza("p1", "2026-06-01"), pizza("p2", "2026-07-01"),
      sushi("s1", "2026-06-01"), sushi("s2", "2026-07-01")
    ]);
    expect(outcome).toEqual({ kind: "stand", reason: "balanced-evidence" });
  });

  it("without full stamps the law falls back to plain votes, and the prose stops claiming an order", () => {
    const outcome = resolveTypedConflicts("What is my favorite food?", [
      pizza("p1", "2026-06-01"), pizza("p2", "2026-07-01"), pizza("p3", "2026-07-02"),
      fact("s1", "my favorite food is sushi", undefined, "preference")
    ]);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind === "resolve") {
      expect(outcome.winnerIds).toEqual(["p1", "p2", "p3"]);
      expect(outcome.answer).toContain("3 observations vs 1");
      expect(outcome.answer).not.toContain("newer");
      expect(outcome.answer).not.toContain("shifted");
    }
  });
});

describe("resolveTypedConflicts — the disposition law", () => {
  it("the query shape is pinned", () => {
    expect(DISPOSITION_QUERY_SHAPE.test("What will I want to eat for dinner tonight?")).toBe(true);
    expect(DISPOSITION_QUERY_SHAPE.test("What is my favorite food?")).toBe(false);
  });

  // ONE evidence set, TWO questions, TWO winners — the owner's spec in one fixture: the current-value
  // question reads the weight of evidence (tacos: newer cluster, B = ln 1.5 = .405 vs ramen's
  // ln 1.102 = .097); the PREDICTION question brings its own context term ("weekend"), which links
  // only to the ramen observations and adds W·S = 2/5 = .4 — so the connections flip the winner.
  const evidence = [
    fact("r1", "my favorite dinner is ramen on weekends", "2026-07-19", "preference"),
    fact("r2", "my favorite dinner is ramen on weekends", "2026-07-22", "preference"),
    fact("r3", "my favorite dinner is ramen on weekends", "2026-07-25", "preference"),
    fact("t1", "my favorite dinner is tacos", "2026-07-26", "preference"),
    fact("t2", "my favorite dinner is tacos", "2026-07-30", "preference")
  ];

  it("a current-value question reads the weight of evidence: tacos", () => {
    const outcome = resolveTypedConflicts("What is my favorite dinner?", evidence);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind === "resolve") {
      expect(outcome.law).toBe("weight-of-evidence");
      expect(outcome.winnerIds).toEqual(["t1", "t2"]);
    }
  });

  it("a prediction question aggregates the distribution PLUS the question's own connections: ramen", () => {
    const outcome = resolveTypedConflicts("What will I want to eat for dinner this weekend?", evidence);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind === "resolve") {
      expect(outcome.law).toBe("disposition-aggregate");
      expect(outcome.winnerIds).toEqual(["r1", "r2", "r3"]);
      expect(outcome.answer).toContain("Most likely");
      expect(outcome.answer).toContain("connected to the question's own context (weekend)");
    }
  });
});

describe("resolveTypedConflicts — the guards, tested harder than the wins", () => {
  it("episodic pairs coexist and NEVER convert", () => {
    const outcome = resolveTypedConflicts("Which concert did Ana attend?", [
      fact("e1", "Ana attended the jazz concert downtown", "2026-05-03", "episodic"),
      fact("e2", "Ana attended the rock concert downtown", "2026-06-07", "episodic")
    ]);
    expect(outcome).toEqual({ kind: "stand", reason: "episodic-coexist" });
  });

  it("mixed types have no single law and stand", () => {
    const outcome = resolveTypedConflicts("What about the standup time slot?", [
      fact("m1", "our standup time slot is 9am", "2026-01-10", "semantic"),
      fact("m2", "hate our standup time slot at 11am", "2026-03-02", "preference")
    ]);
    expect(outcome).toEqual({ kind: "stand", reason: "mixed-or-unknown" });
  });

  it("SLOT-SHAPE GATE: near-duplicate PROSE never resolves, whatever its stamps say", () => {
    // The HaluMem census population in miniature: two templated assistant turns, Jaccard >= 0.5,
    // both stamped and orderable — and neither remainder is a value. The refusal stands, named.
    const outcome = resolveTypedConflicts("What does the assistant say about the wellness routine plan?", [
      fact(
        "p1",
        "assistant: your wellness routine plan is inspiring and your structured approach to health goals shows real discipline and growth",
        "2026-01-10"
      ),
      fact(
        "p2",
        "assistant: your wellness routine plan is inspiring and your creative approach to fitness goals shows real curiosity and momentum",
        "2026-03-02"
      )
    ]);
    expect(outcome).toEqual({ kind: "stand", reason: "not-slot-shaped" });
  });

  it("SLOT-SHAPE GATE: a multi-word slot VALUE is still inside the bound", () => {
    const outcome = resolveTypedConflicts("Where is the annual company retreat venue?", [
      fact("f1", "the annual company retreat venue is the mountain lodge", "2026-01-10", "semantic"),
      fact("f2", "the annual company retreat venue is the seaside hotel", "2026-03-02", "semantic")
    ]);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind === "resolve") {
      expect(outcome.currentId).toBe("f2");
      expect(outcome.answer).toContain("seaside hotel");
      expect(outcome.answer).toContain("mountain lodge");
    }
  });

  it("QUESTION GATE: a conflict about some OTHER subject never licenses a conversion", () => {
    const outcome = resolveTypedConflicts("Where did Maria travel in June?", [
      fact("f1", "the team standup time is 9am daily", "2026-01-10", "semantic"),
      fact("f2", "the team standup time is 11am daily", "2026-03-02", "semantic")
    ]);
    expect(outcome).toEqual({ kind: "stand", reason: "question-mismatch" });
  });

  it("no detected conflict — nothing to resolve, nothing converted", () => {
    const outcome = resolveTypedConflicts("What is the standup time?", [
      fact("f1", "the team standup time is 9am daily", "2026-01-10", "semantic"),
      fact("x1", "Maria travelled to Lisbon in June", "2026-06-05", "episodic")
    ]);
    expect(outcome).toEqual({ kind: "stand", reason: "no-conflict" });
  });

  it("two equally question-relevant slots are ambiguous and stand", () => {
    const outcome = resolveTypedConflicts("What changed about the standup time and the demo day?", [
      fact("f1", "the standup time is 9am", "2026-01-10", "semantic"),
      fact("f2", "the standup time is 11am", "2026-03-02", "semantic"),
      fact("g1", "the demo day is Friday", "2026-01-10", "semantic"),
      fact("g2", "the demo day is Monday", "2026-03-02", "semantic")
    ]);
    expect(outcome.kind).toBe("stand");
  });

  it("every resolve QUOTES: cited texts appear verbatim in the answer — the falsifier's property", () => {
    const older = fact("f1", "the team standup time is 9am daily", "2026-01-10", "semantic");
    const newer = fact("f2", "the team standup time is 11am daily", "2026-03-02", "semantic");
    const outcome = resolveTypedConflicts("What time is the team standup?", [older, newer]);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind === "resolve") {
      const byId = new Map([older, newer].map((f) => [f.id, f]));
      for (const id of outcome.citedIds) {
        expect(outcome.answer).toContain((byId.get(id) as TypedFact).text);
      }
    }
  });
});

describe("applyTypedResolutionBeforeRefusal — the seam", () => {
  const older = fact("f1", "the team standup time is 9am daily", "2026-01-10", "semantic");
  const newer = fact("f2", "the team standup time is 11am daily", "2026-03-02", "semantic");

  it("converts a strict refusal when the law resolves", () => {
    const result = applyTypedResolutionBeforeRefusal({
      questionText: "What time is the team standup?",
      facts: [older, newer],
      rawAnswer: "no information available"
    });
    expect(result.converted).toBe(true);
    expect(result.answer).toContain("11am");
  });

  it("NEVER edits a non-refusal, even when a resolvable conflict is present", () => {
    const result = applyTypedResolutionBeforeRefusal({
      questionText: "What time is the team standup?",
      facts: [older, newer],
      rawAnswer: "9am daily"
    });
    expect(result.converted).toBe(false);
    expect(result.answer).toBe("9am daily");
  });

  it("keeps the refusal, unedited, when the law stands", () => {
    const result = applyTypedResolutionBeforeRefusal({
      questionText: "Where did Maria travel in June?",
      facts: [older, newer],
      rawAnswer: "no information available"
    });
    expect(result.converted).toBe(false);
    expect(result.answer).toBe("no information available");
  });
});

describe("procedural records STAND — the 2026-08-08 amendment, proven as a behaviour change", () => {
  // Two states of one skill, stamped and orderable. Under the pre-amendment mapping
  // (`procedural -> fact`) this resolved by latest-valid: a stamp law applied to a disposition, which
  // is a branch error — a skill is not superseded by its latest mention. It now stands.
  const older = { id: "p1", text: "my rollback method is bluegreen", timestamp: "2026-01-10", kind: "procedural" as const };
  const newer = { id: "p2", text: "my rollback method is snapshot", timestamp: "2026-05-10", kind: "procedural" as const };

  it("classifies a declared procedural record as its own class", () => {
    expect(classifyFact(older)).toBe("procedural");
  });

  it("stands under a named reason instead of superseding by stamp", () => {
    const outcome = resolveTypedConflicts("What is my rollback method?", [older, newer]);
    expect(outcome.kind).toBe("stand");
    if (outcome.kind !== "stand") return;
    expect(outcome.reason).toBe("procedural-disposition");
  });

  it("leaves the SAME evidence resolvable when the records are declared semantic", () => {
    // The contrast that makes the previous cell a claim about the TYPE and not about the texts.
    const outcome = resolveTypedConflicts("What is my rollback method?", [
      { ...older, kind: "semantic" },
      { ...newer, kind: "semantic" }
    ]);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind !== "resolve") return;
    expect(outcome.law).toBe("latest-valid");
    expect(outcome.currentId).toBe("p2");
  });

  it("declares the amendment in the rule data", () => {
    expect(TYPED_RESOLUTION_RULE.amendments.some((a) => a.includes("procedural"))).toBe(true);
    expect(TYPED_RESOLUTION_RULE.laws.procedural).toContain("stand");
  });
});

describe("the rules ship as data", () => {
  it("the slot-shape bound is published in the rule and pinned", () => {
    expect(SLOT_ASSERTION_TOKEN_BOUND).toBe(8);
    expect(TYPED_RESOLUTION_RULE.constants.slotAssertionTokenBound).toBe(SLOT_ASSERTION_TOKEN_BOUND);
    expect(TYPED_RESOLUTION_RULE.slotShapeGate).toContain("not-slot-shaped");
  });

  it("rule ids and the terminal condition are frozen", () => {
    expect(TYPED_RESOLUTION_RULE.id).toBe("TYPED-RESOLUTION/2026-08-08");
    expect(TYPED_CONFLICT_SELECTION_RULE_2026_08_08.id).toBe("TYPEDCONF-a-f/2026-08-08");
    expect(TYPED_CONFLICT_SELECTION_RULE_2026_08_08.terminal).toBe("c");
    expect(Object.isFrozen(TYPED_RESOLUTION_RULE)).toBe(true);
    expect(Object.isFrozen(TYPED_CONFLICT_SELECTION_RULE_2026_08_08)).toBe(true);
  });
});

describe("the question gate refuses a bare subject NAME — the 2026-08-11 amendment, defect (b)", () => {
  // Quoted from SLOT-EXTRACTION-2026-08-08 §4(b) and the pre-amendment replay row it cites: an EVENTS
  // question cleared the gate against a component about DISLIKES on the subject's forename and
  // surname alone, then resolved it. The states below are the same user's real slot-shaped records.
  const question = "Did Ananya Sharma attend any other events on Aug 11, 2033 besides the gaming expo?";
  const dislikes: TypedFact[] = [
    fact("b-old", "Ananya Sharma Sports they dislike: Boxing", "Sep 06, 2025, 17:41:43"),
    fact("b-new", "Ananya Sharma Sports they dislike: Tennis", "Apr 08, 2027, 22:12:17")
  ];

  it("stands as name-only-match where the pre-amendment gate cleared on two name tokens", () => {
    const outcome = resolveTypedConflicts(question, dislikes);
    expect(outcome.kind).toBe("stand");
    if (outcome.kind !== "stand") return;
    expect(outcome.reason).toBe("name-only-match");
  });

  it("still answers a question that names the SLOT and not just the person", () => {
    const outcome = resolveTypedConflicts("Which sport does Ananya Sharma dislike?", dislikes);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind !== "resolve") return;
    expect(outcome.currentId).toBe("b-new");
  });

  it("reads names off the source's own casing, never a lexicon of this corpus's personas", () => {
    const names = properNounStems(["Ananya Sharma Sports they dislike: Boxing"]);
    expect(names.has(porterStem("ananya"))).toBe(true);
    expect(names.has(porterStem("sharma"))).toBe(true);
    // The slot vocabulary is NOT a name, which is why the contrast question above still resolves.
    expect(names.has(porterStem("dislike"))).toBe(false);
    // A lone capitalized opener is undecidable and is not claimed as a name.
    expect(properNounStems(["Boxing is disliked"]).has(porterStem("boxing"))).toBe(false);
  });
});

describe("the as-of gate bounds latest-valid — the 2026-08-11 amendment, defect (c)", () => {
  // Quoted from SLOT-EXTRACTION-2026-08-08 §4(c): a November 2027 income question was answered by a
  // record stamped 1 DECEMBER 2027. Both texts are the replay's own, with the gold "not specified".
  const income: TypedFact[] = [
    fact("c-old", "Donald Smith's monthly income is 17000 USD", "Sep 05, 2025, 10:05:40"),
    fact("c-new", "Donald Smith's monthly income increased to $25,000", "Dec 01, 2027, 15:27:42")
  ];

  it("DOCUMENTED DEFECT (c), re-opened: a December record DOES answer a November question", () => {
    // The as-of gate was WITHDRAWN 2026-08-11 under F4 — its standard was proven-on-a-population and
    // population proof is measured-impossible on every owned corpus. This pin keeps the re-opened
    // defect VISIBLE while the suite stays green; it flips back to `as-of-bounded` if the gate is ever
    // re-registered. GATE3-WITHDRAWAL-AND-SEAM-WIRING-2026-08-11.md.
    const outcome = resolveTypedConflicts("What was Donald Smith's monthly income in November 2027?", income);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind !== "resolve") return;
    expect(outcome.currentId).toBe("c-new");
  });

  it("is inert on the same records when the question carries no as-of qualifier", () => {
    const outcome = resolveTypedConflicts("What is Donald Smith's monthly income?", income);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind !== "resolve") return;
    expect(outcome.currentId).toBe("c-new");
  });

  it("is unaffected by the withdrawal: a same-day as-of question still answers", () => {
    const sameDay: TypedFact[] = [
      fact("d-old", "Sarah Garcia's highest education level is Master", "Sep 01, 2025, 09:00:00"),
      fact("d-new", "Sarah Garcia's highest education level is PhD", "Sep 04, 2025, 11:35:32")
    ];
    const outcome = resolveTypedConflicts(
      "What is Sarah Garcia's highest education level as of September 4, 2025?",
      sameDay
    );
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind !== "resolve") return;
    expect(outcome.currentId).toBe("d-new");
  });

  it("keeps `questionAsOfBound` as a diagnostic utility, consulted by no law", () => {
    const november = questionAsOfBound("What was the income in November 2027?");
    const december = questionAsOfBound("What was the income in December 2027?");
    expect(november).toBeDefined();
    expect(december).toBeDefined();
    expect(november as number).toBeLessThan(december as number);
    // A day grain admits its whole day.
    expect(questionAsOfBound("as of September 4, 2025") as number).toBeGreaterThan(
      parseStampExtended("Sep 04, 2025, 23:59:58") as number
    );
    // No qualifier, and a bare date with no at-or-before preposition, both yield no bound.
    expect(questionAsOfBound("What is Donald Smith's monthly income?")).toBeUndefined();
    expect(questionAsOfBound("Was the November 2027 figure correct?")).toBeUndefined();
  });

  it("pins the WITHDRAWN contract: the switch ships true and the consult is not run", () => {
    // Re-entry is ONE FLAG: flip `AS_OF_GATE_WITHDRAWN` to false and the consult below it returns
    // `as-of-bounded` again on the row (c) shape pinned above. The original expectation is recorded
    // in GATE3-WITHDRAWAL-AND-SEAM-WIRING-2026-08-11.md §1 for whoever re-registers it.
    expect(AS_OF_GATE_WITHDRAWN).toBe(true);
  });

  it("declares the gate-2 amendment, and records the as-of gate as WITHDRAWN", () => {
    expect(TYPED_RESOLUTION_RULE.amendments.some((a) => a.includes("name-only-match"))).toBe(true);
    // Amendments are append-only: the gate's own entry stays AND a withdrawal entry is added.
    expect(TYPED_RESOLUTION_RULE.amendments.some((a) => a.includes("AS-OF GATE is WITHDRAWN"))).toBe(true);
    expect(TYPED_RESOLUTION_RULE.questionGate).toContain("NOT A NAME");
    expect(TYPED_RESOLUTION_RULE.asOfGate).toContain("WITHDRAWN");
    // The id is UNCHANGED: the frozen probes of both prior lanes bind to it.
    expect(TYPED_RESOLUTION_RULE.id).toBe("TYPED-RESOLUTION/2026-08-08");
  });
});

describe("a ONE-TOKEN subject name may not clear the gate either — amendment A, 2026-08-11", () => {
  // Quoted from the registered 20-user run: NINE of ten gold-absent breaches were this component,
  // reached through `christopher` plus the possessive fragment `s` that `normalizeTokens` leaves
  // behind. The slot vocabulary contributed nothing, and the gold answer is "not provided".
  const clothing: TypedFact[] = [
    fact("a-old", "Christopher's clothing preference is liking comfortable cardigans", "Sep 06, 2025, 10:00:00"),
    fact("a-new", "Christopher's clothing preference is liking ethically produced cardigans", "Mar 02, 2027, 10:00:00")
  ];

  it("stands: a possessive fragment is not a second shared token", () => {
    const outcome = resolveTypedConflicts("What is Christopher Anderson's middle name?", clothing);
    expect(outcome.kind).toBe("stand");
    if (outcome.kind !== "stand") return;
    expect(outcome.reason).toBe("name-only-match");
  });

  it("still answers when the question names the slot", () => {
    const outcome = resolveTypedConflicts("What is Christopher's clothing preference?", clothing);
    expect(outcome.kind).toBe("resolve");
  });

  it("keeps a WHOLE length-1 word — amendment D narrows A to fragments only", () => {
    // "Where do I live?" over first-person state records: `i` is a whole word, not a possessive
    // fragment, so it still counts toward the gate. Measured on the authored set, where A's
    // length-only filter refused this outright.
    const home: TypedFact[] = [
      fact("h1", "I live in Austin", "2026-03-01"),
      fact("h2", "I live in Denver", "2028-07-19")
    ];
    const outcome = resolveTypedConflicts("Where do I live?", home);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind !== "resolve") return;
    expect(outcome.currentId).toBe("h2");
  });

  it("declares amendments A and D in the rule data", () => {
    expect(TYPED_RESOLUTION_RULE.amendments.some((a) => a.includes("length >= 2"))).toBe(true);
    expect(TYPED_RESOLUTION_RULE.amendments.some((a) => a.includes("amendment D"))).toBe(true);
    expect(TYPED_RESOLUTION_RULE.questionGate).toContain("NO TOKENIZER FRAGMENTS");
  });
});

describe("the amendments VETO but never ELECT — amendment C, 2026-08-11", () => {
  // The registration named this hazard in advance (Q5): dropping a name-only component can leave a
  // formerly TIED component alone and eligible. On both measured populations that converted a Memory
  // Boundary question the PRE-gate law had correctly stood on. Competition is therefore judged on the
  // PRE-amendment score over every component the PRE-amendment gate would have admitted.
  const nameOnlySide: TypedFact[] = [
    fact("n1", "Martin Mark likes Durian cake", "Sep 06, 2025, 10:00:00"),
    fact("n2", "Martin Mark likes Durian pie", "Mar 02, 2027, 10:00:00")
  ];
  const slotSide: TypedFact[] = [
    fact("g1", "Martin Mark gym is Iron", "Sep 06, 2025, 10:00:00"),
    fact("g2", "Martin Mark gym is Steel", "Mar 02, 2027, 10:00:00")
  ];

  it("a vetoed component still COMPETES: a restored tie stands as ambiguous-slots", () => {
    // Both components score 3 shared tokens against this question, so the pre-gate law tied them.
    const outcome = resolveTypedConflicts("Did Martin Mark bring Durian to the gym?", [
      ...nameOnlySide,
      ...slotSide
    ]);
    expect(outcome.kind).toBe("stand");
    if (outcome.kind !== "stand") return;
    expect(outcome.reason).toBe("ambiguous-slots");
  });

  it("a strictly LOWER-scoring name-only component does not block a legitimate winner", () => {
    // Here the slot component outscores the name-only one, so the pre-gate winner is eligible.
    const outcome = resolveTypedConflicts("Which gym does Martin Mark use?", [...nameOnlySide, ...slotSide]);
    expect(outcome.kind).toBe("resolve");
    if (outcome.kind !== "resolve") return;
    expect(outcome.currentId).toBe("g2");
  });

  it("a strictly TOP name-only component is vetoed, not replaced by the runner-up", () => {
    const outcome = resolveTypedConflicts("Did Martin Mark enjoy the Durian?", [...nameOnlySide, ...slotSide]);
    expect(outcome.kind).toBe("stand");
    if (outcome.kind !== "stand") return;
    expect(outcome.reason).toBe("name-only-match");
  });

  it("declares amendment C in the rule data", () => {
    expect(TYPED_RESOLUTION_RULE.amendments.some((a) => a.includes("never ELECT"))).toBe(true);
  });
});
