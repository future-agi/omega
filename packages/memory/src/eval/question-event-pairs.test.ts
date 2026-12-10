import { expect, it } from "vitest";
import { buildAnswerPrompt, type AnswerContextOptions } from "./answering.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

const item = (id: string, text: string, timestamp?: string): MemoryEvalCorpusItem => ({ id, sessionId: id, text, ...(timestamp === undefined ? {} : { timestamp }) });
const question = (text: string, questionType = "temporal"): MemoryEvalQuestion => ({ id: "q", text, goldAnswer: "x", questionType, evidenceIds: [] });
const corpus = [
  item("lisbon", "Ana: We booked the Lisbon trip.", "2023-03-02"),
  item("porto", "Ana: We booked the Porto trip.", "2023-04-10"),
  item("noise", "Ana: I repainted the fence.", "2023-03-20"),
  item("undated", "Ana: We booked the Madrid trip.")
];
const ranked = corpus.map((m) => m.id);
const base: AnswerContextOptions = { contextK: 4, instruction: "Use only these memories." };
const on = (options: AnswerContextOptions = base): AnswerContextOptions => ({ ...options, questionEventPairs: true });
const render = (q: MemoryEvalQuestion, options: AnswerContextOptions, items = corpus) => buildAnswerPrompt(q, items.map((m) => m.id), items, options).prompt;
const FIRST = "Which came first, the Porto trip or the Lisbon trip, and how many days earlier?";
const pairLine = (prompt: string) => prompt.split("\n").filter((l) => /precedes|same day as/.test(l));
const customCorpus = (...items: MemoryEvalCorpusItem[]) => items;

it("qep: which-came-first renders ordering and day delta citing both record ids", () => {
  const prompt = render(question(FIRST), on());
  expect(pairLine(prompt)).toEqual(["[computed from (lisbon) and (porto): Lisbon trip 2023-03-02 precedes Porto trip 2023-04-10; 39 days]"]);
  expect(prompt.indexOf("precedes")).toBeGreaterThan(prompt.indexOf("Ana: I repainted the fence."));
});

it("qep: a 'between X and Y' question renders the same computed line", () => {
  const prompt = render(question("How many days between the Lisbon trip and the Porto trip?"), on());
  expect(pairLine(prompt)).toHaveLength(1);
  expect(prompt).toContain("; 39 days]");
});

it("qep: a single named event renders nothing", () => {
  expect(pairLine(render(question("When did Ana book the Lisbon trip?"), on()))).toEqual([]);
});

it("qep: an unresolvable or missing time renders nothing", () => {
  expect(pairLine(render(question("Which came first, the Lisbon trip or the Madrid trip, and how many days earlier?"), on()))).toEqual([]);
  expect(pairLine(render(question("Which came first, the Lisbon trip or the Oslo trip, and how many days earlier?"), on()))).toEqual([]);
});

it("qep: a question the strategy does not route as temporal renders nothing", () => {
  expect(pairLine(render(question("Which was earlier, the Porto trip or the Lisbon trip?"), on()))).toEqual([]);
});

it("qep: a non-temporal question renders nothing", () => {
  expect(pairLine(render(question("What did Ana repaint?", "single-hop"), on()))).toEqual([]);
});

it("qep: OFF (absent, false, inherited, accessor) is byte-identical and never runs a getter", () => {
  const q = question(FIRST);
  const reference = render(q, base);
  expect(render(q, { ...base, questionEventPairs: false })).toBe(reference);
  const inherited = Object.create({ questionEventPairs: true }) as Record<string, unknown>;
  Object.assign(inherited, base);
  expect(render(q, inherited as AnswerContextOptions)).toBe(reference);
  let read = 0;
  const accessor = { ...base };
  Object.defineProperty(accessor, "questionEventPairs", { enumerable: true, get() { read++; return true; } });
  expect(render(q, accessor)).toBe(reference);
  expect(read).toBe(0);
  expect(reference).not.toMatch(/precedes/);
});

it("qep: the headline 'which came first, X or Y' shape renders without a 'how many days' tail", () => {
  const q = question("Which came first, the Lisbon trip or the Porto trip?", "single-hop");
  expect(pairLine(render(q, on()))).toHaveLength(1);
  expect(pairLine(render(question("Which came first, the Lisbon trip or the Porto trip?"), on()))).toHaveLength(1);
});

it("qep: the line says it is computed", () => {
  const lines = pairLine(render(question(FIRST), on()));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^\[computed from /);
});

it("qep: a record that dates its event with an unresolvable phrase is not given its write stamp", () => {
  const items = customCorpus(
    item("lisbon", "Ana: In 2019 we booked the Lisbon trip.", "2023-03-02"),
    item("porto", "Ana: We booked the Porto trip.", "2023-04-10")
  );
  expect(pairLine(render(question(FIRST), on(), items))).toEqual([]);
  const summer = customCorpus(
    item("lisbon", "Ana: We booked the Lisbon trip.", "2023-03-02"),
    item("porto", "Ana: Last summer we booked the Porto trip.", "2023-04-10")
  );
  expect(pairLine(render(question(FIRST), on(), summer))).toEqual([]);
});

it("qep: a negated mention is not an event record", () => {
  const items = customCorpus(
    item("paris", "Ana: I did not go to Paris.", "2023-03-02"),
    item("rome", "Ana: I went to Rome.", "2023-04-10")
  );
  expect(pairLine(render(question("Which came first, Paris or Rome, and how many days earlier?"), on(), items))).toEqual([]);
});

it("qep: stop-word-like names render nothing", () => {
  const items = customCorpus(
    item("a", "Ana: One trip was great.", "2023-03-02"),
    item("b", "Ana: The other trip was fine.", "2023-04-10")
  );
  expect(pairLine(render(question("Which came first, the one or the other, and how many days earlier?"), on(), items))).toEqual([]);
});
