import { describe, expect, it } from "vitest";
import { answerQuestion, answerQuestionWithSourcePassages, type AnswerContextOptions } from "./answering.js";
import type { JudgeModel } from "./judge.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

/** A model that replays scripted replies in order and records every prompt it was sent. */
function scripted(...replies: string[]): JudgeModel & { readonly prompts: string[] } {
  const prompts: string[] = [];
  return {
    id: "scripted",
    prompts,
    complete: async ({ prompt }) => {
      prompts.push(prompt);
      return replies[Math.min(prompts.length - 1, replies.length - 1)] ?? "";
    }
  };
}

const corpus: readonly MemoryEvalCorpusItem[] = [
  { id: "m1", text: "Back in May I visited Paris with Sam.", sessionId: "s1", timestamp: "2026-05-20" },
  { id: "m2", text: "As I said, my Paris trip in May was great.", sessionId: "s2", timestamp: "2026-06-02" },
  { id: "m3", text: "I visited Rome in June.", sessionId: "s3", timestamp: "2026-06-25" },
  { id: "m4", text: "The weather was nice all week.", sessionId: "s4", timestamp: "2026-07-01" }
];
const aggregate: MemoryEvalQuestion = { id: "q1", text: "How many different cities did I visit?", goldAnswer: "2", questionType: "multi-session", evidenceIds: ["m1", "m3"] };
const direct: MemoryEvalQuestion = { id: "q2", text: "What was the weather like?", goldAnswer: "nice", questionType: "single-session-user", evidenceIds: ["m4"] };
const ranked = ["m1", "m2", "m3", "m4"];
const off = { contextK: 10 } as AnswerContextOptions;
const on = { contextK: 10, aggregateLedger: true } as AnswerContextOptions;
const tuple = (item: string, recordId: string, span: string, date?: string) => ({ item, recordId, span, ...(date === undefined ? {} : { date }) });
const extraction = (...tuples: object[]) => JSON.stringify(tuples);

async function offPrompt(): Promise<string> {
  const baseline = scripted("Answer: 2");
  await answerQuestion(baseline, aggregate, ranked, corpus, off);
  return baseline.prompts[0]!;
}

describe("aggregateLedger fix: the ledger shows only words a record really contains (lens #6336 P1)", () => {
  it("a one-word span such as \"the\" with an unrelated item is dropped", async () => {
    const model = scripted(extraction(tuple("skydiving in Peru", "m4", "The")), "Answer: 0");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts[1]).toBe(await offPrompt());
    expect(result.aggregateLedger).toMatchObject({ counted: 0, dropped: 1 });
  });

  it("a span shorter than eight letters or digits is dropped even when it is verbatim", async () => {
    const model = scripted(extraction(tuple("visited", "m1", "visited")), "Answer: 0");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts[1]).toBe(await offPrompt());
    expect(result.aggregateLedger).toMatchObject({ counted: 0, dropped: 1 });
  });

  it("an item whose content words are not all in the span is dropped", async () => {
    const model = scripted(extraction(tuple("Paris trip", "m1", "visited Paris")), "Answer: 0");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts[1]).toBe(await offPrompt());
    expect(result.aggregateLedger).toMatchObject({ counted: 0, dropped: 1 });
  });

  it("an item that forges other record ids is dropped", async () => {
    const model = scripted(extraction(tuple("Paris [m1], Berlin [m4], Oslo", "m1", "visited Paris")), "Answer: 0");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts[1]).not.toContain("Berlin");
    expect(model.prompts[1]).not.toContain("Oslo");
    expect(result.aggregateLedger).toMatchObject({ counted: 0, dropped: 1 });
  });

  it("renders the verbatim span with its record id, never the model's item", async () => {
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris")), "Answer: 1");
    await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(model.prompts[1]).toContain('"visited Paris" [m1]');
    expect(model.prompts[1]).toMatch(/Counted 1 \(distinct by record and date; a reworded repeat may still appear twice\): "visited Paris" \[m1\]\n/);
  });

  it("a record that is NFD still matches an NFC span", async () => {
    const zurich: MemoryEvalCorpusItem[] = [{ id: "z1", text: "Last year I visited Zürich for work.", sessionId: "s9", timestamp: "2026-01-01" }];
    const model = scripted(extraction(tuple("Zürich", "z1", "visited Zürich")), "Answer: 1");
    const result = await answerQuestion(model, aggregate, ["z1"], zurich, on);
    expect(result.aggregateLedger).toMatchObject({ counted: 1, dropped: 0 });
    expect(model.prompts[1]).toContain("[z1]");
  });
});

describe("aggregateLedger fix: merge only what the records prove is one event (lens #6336 P2)", () => {
  it("a reworded repeat in two records stays two lines", async () => {
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris", "2026-05"), tuple("Paris trip", "m2", "Paris trip in May", "2026-05")), "Answer: 2");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.aggregateLedger).toMatchObject({ counted: 2 });
    expect(model.prompts[1]).toContain("Counted 2 (distinct by record and date");
  });

  it("the same name with no date in two different records is not merged", async () => {
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris"), tuple("Paris", "m2", "my Paris trip in May")), "Answer: 2");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.aggregateLedger).toMatchObject({ counted: 2 });
  });

  it("the same name with different dates in two records is not merged", async () => {
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris", "2026-05-01"), tuple("Paris", "m2", "my Paris trip in May", "2026-05-02")), "Answer: 2");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.aggregateLedger).toMatchObject({ counted: 2 });
  });

  it("equal dates written in different formats merge across records", async () => {
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris", "2026-05-01"), tuple("Paris", "m2", "my Paris trip in May", "May 1, 2026")), "Answer: 1");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.aggregateLedger).toMatchObject({ counted: 1, dropped: 0 });
  });

  it("the same name twice in one record merges", async () => {
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris"), tuple("Paris", "m1", "Back in May I visited Paris")), "Answer: 1");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.aggregateLedger).toMatchObject({ counted: 1, dropped: 0 });
  });

  it("an exact duplicate merge is not counted in dropped", async () => {
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris"), tuple("Paris", "m1", "visited Paris")), "Answer: 1");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.aggregateLedger).toMatchObject({ counted: 1, dropped: 0 });
  });
});

describe("aggregateLedger fix: reading the reply (lens #6336 P2)", () => {
  const good = extraction(tuple("Paris", "m1", "visited Paris"));
  it("prose brackets before the array do not defeat the parse", async () => {
    const model = scripted(`From [m1] and [m3]:\n${good}\nDone [ok].`, "Answer: 1");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.aggregateLedger).toMatchObject({ counted: 1, parsed: true });
  });
  it("a fenced json block is read first", async () => {
    const model = scripted(`See [1] below.\n\`\`\`json\n${good}\n\`\`\``, "Answer: 1");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.aggregateLedger).toMatchObject({ counted: 1, parsed: true });
  });
  it("no array reports parsed false; an empty array reports parsed true", async () => {
    const none = await answerQuestion(scripted("sorry, no list", "Answer: 2"), aggregate, ranked, corpus, on);
    expect(none.aggregateLedger).toMatchObject({ counted: 0, dropped: 0, parsed: false, inserted: false });
    const empty = await answerQuestion(scripted("[]", "Answer: 0"), aggregate, ranked, corpus, on);
    expect(empty.aggregateLedger).toMatchObject({ counted: 0, dropped: 0, parsed: true, inserted: false });
  });
  it("a reply error propagates instead of silently becoming an OFF answer", async () => {
    const failing: JudgeModel = { id: "failing", complete: async () => { throw new Error("extraction failed"); } };
    await expect(answerQuestion(failing, aggregate, ranked, corpus, on)).rejects.toThrow("extraction failed");
  });
});

describe("aggregateLedger fix: one reading of the question, one byId map, honest accounting (lens #6336 P2/P3)", () => {
  /** The first read gives the real text; every later read differs, as a stateful accessor can. */
  function stateful(base: MemoryEvalQuestion): { readonly question: MemoryEvalQuestion; reads(): number } {
    let reads = 0;
    const question = { ...base } as { text: string } & Record<string, unknown>;
    Object.defineProperty(question, "text", { enumerable: true, get() { reads += 1; return reads === 1 ? base.text : `${base.text} (read ${reads})`; } });
    return { question: question as unknown as MemoryEvalQuestion, reads: () => reads };
  }
  it("a stateful question getter still gets its ledger line, and the result says inserted", async () => {
    const probe = stateful(aggregate);
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris")), "Answer: 1");
    const result = await answerQuestion(model, probe.question, ranked, corpus, on);
    expect(model.prompts[1]).toContain('"visited Paris" [m1]');
    expect(result.aggregateLedger).toMatchObject({ counted: 1, inserted: true });
  });
  it("ON reads the question getter no more often than OFF on a non-aggregate question", async () => {
    const a = stateful(direct), b = stateful(direct);
    await answerQuestion(scripted("nice"), a.question, ranked, corpus, off);
    const model = scripted("nice");
    const result = await answerQuestion(model, b.question, ranked, corpus, on);
    expect(model.prompts).toHaveLength(1);
    expect(b.reads()).toBeLessThanOrEqual(a.reads());
    expect(Object.hasOwn(result, "aggregateLedger")).toBe(false);
  });
  it("a corpus with a duplicate id is read the way the prompt reads it (last wins)", async () => {
    const dup: MemoryEvalCorpusItem[] = [
      { id: "d1", text: "I visited Oslo in the winter.", sessionId: "s1", timestamp: "2026-01-01" },
      { id: "d1", text: "I visited Lima in the autumn.", sessionId: "s1", timestamp: "2026-02-01" }
    ];
    const model = scripted(extraction(tuple("Lima", "d1", "visited Lima in the autumn"), tuple("Oslo", "d1", "visited Oslo in the winter")), "Answer: 1");
    const result = await answerQuestion(model, aggregate, ["d1"], dup, on);
    expect(model.prompts[0]).toContain("Lima");
    expect(result.aggregateLedger).toMatchObject({ counted: 1, dropped: 1 });
  });
  it("promptTokensEstimate covers the inserted line and the extraction call is reported separately", async () => {
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris")), "Answer: 1");
    const result = await answerQuestion(model, aggregate, ranked, corpus, on);
    expect(result.promptTokensEstimate).toBe(Math.ceil(model.prompts[1]!.length / 4));
    expect(result.aggregateLedger?.extractionTokensEstimate).toBe(Math.ceil(model.prompts[0]!.length / 4));
  });
});

describe("aggregateLedger fix: the packed prompt budget is kept", () => {
  const pack = (max: number) => ({ sourcePassagePack: true, anchors: [], admittedRaw: [], countTokens: (prompt: string) => prompt.length, maxPromptTokens: max });
  it("skips the line, reports skipped budget, and sends the packed prompt unchanged when it would not fit", async () => {
    // The packer counts characters here, so the budget is the OFF prompt plus five characters: the ledger line cannot fit.
    const base2 = scripted("Answer: 2");
    await answerQuestionWithSourcePassages(base2, aggregate, ranked, corpus, off, pack(100_000));
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris")), "Answer: 1");
    const result = await answerQuestionWithSourcePassages(model, aggregate, ranked, corpus, on, pack(base2.prompts[0]!.length + 5));
    expect(model.prompts[1]).toBe(base2.prompts[0]);
    expect(result.aggregateLedger).toMatchObject({ counted: 1, inserted: false, skipped: "budget" });
  });
  it("inserts the line when the budget allows it", async () => {
    const model = scripted(extraction(tuple("Paris", "m1", "visited Paris")), "Answer: 1");
    const result = await answerQuestionWithSourcePassages(model, aggregate, ranked, corpus, on, pack(100_000));
    expect(model.prompts[1]).toContain('"visited Paris" [m1]');
    expect(result.aggregateLedger).toMatchObject({ inserted: true });
    expect(result.aggregateLedger).not.toHaveProperty("skipped");
  });
});
