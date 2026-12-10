import { describe, expect, it, vi } from "vitest";
import { buildContextPack, renderContextPack } from "../stores/memory.js";
import type { MemoryRecord, MemorySearchResult } from "../types.js";
import { buildAnswerPrompt, type AnswerContextOptions } from "./answering.js";
import type { MemoryEvalCorpusItem, MemoryEvalQuestion } from "./types.js";

// Synthetic contract fixtures only; these are not benchmark questions or accuracy evidence.
const S1 = "2023/05/01 (Mon) 10:00";
const S2 = "2023/05/08 (Mon) 09:00";
const S3 = "2023/05/15 (Mon) 08:00";
const turn = (id: string, sessionId: string, timestamp: string, speaker: string, text: string): MemoryEvalCorpusItem =>
  ({ id, sessionId, timestamp, speaker, text });
// Producer order: sessions are listed out of date order, turns in position order within each.
const CORPUS: MemoryEvalCorpusItem[] = [
  turn("s2-0", "s2", S2, "user", "Max learned to sit."),
  turn("s2-1", "s2", S2, "assistant", "Great progress."),
  turn("s1-0", "s1", S1, "user", "I adopted a beagle named Max."),
  turn("s1-1", "s1", S1, "assistant", "Congratulations on Max!"),
  turn("s3-0", "s3", S3, "user", "I moved to Denver."),
  turn("s3-1", "s3", S3, "user", "Max loves the snow."),
  { id: "fact-1", sessionId: "facts", timestamp: "2023/04/01 (Sat) 00:00", text: "Dana works as a nurse." },
  { id: "doc-1", sessionId: "docs", text: "Denver guide: dogs are welcome in most parks." }
];
// Served by rank, across sessions and out of session order.
const RANKED = ["s3-1", "s1-1", "s2-0", "s3-0", "s1-0"];
const QUESTION: MemoryEvalQuestion = { id: "q1", text: "What did Max learn?", goldAnswer: "to sit", questionType: "single-session-user", evidenceIds: ["s2-0"] };
const OPTIONS: AnswerContextOptions = { contextK: 10 };
const ON: AnswerContextOptions = { ...OPTIONS, sessionGroupedContext: true } as AnswerContextOptions;

/** The memories section: from its header to the blank line before the question. */
function memories(prompt: string): string {
  return prompt.slice(prompt.indexOf("Memories"), prompt.lastIndexOf("\n\nQuestion: "));
}

describe("sessionGroupedContext on the eval answer prompt (opt-in)", () => {
  it("groups served turns by session in chronological order with session date headers", () => {
    const off = buildAnswerPrompt(QUESTION, RANKED, CORPUS, OPTIONS);
    const on = buildAnswerPrompt(QUESTION, RANKED, CORPUS, ON);
    expect(memories(on.prompt)).toBe([
      "Memories, grouped by session, oldest session first:",
      `Session 1 — ${S1}`,
      "User: I adopted a beagle named Max.",
      "Assistant: Congratulations on Max!",
      `Session 2 — ${S2}`,
      "User: Max learned to sit.",
      `Session 3 — ${S3}`,
      "User: I moved to Denver.",
      "User: Max loves the snow."
    ].join("\n"));
    expect(on.contextIds).toStrictEqual(["s1-0", "s1-1", "s2-0", "s3-0", "s3-1"]);
    // The instruction above and the question/footer below are untouched.
    expect(on.prompt.slice(0, on.prompt.indexOf("Memories"))).toBe(off.prompt.slice(0, off.prompt.indexOf("Memories")));
    expect(on.prompt.slice(on.prompt.lastIndexOf("\n\nQuestion: "))).toBe(off.prompt.slice(off.prompt.lastIndexOf("\n\nQuestion: ")));
    expect(on.contextK).toBe(off.contextK);
  });

  it("non-conversation items render after the sessions and every item appears exactly once", () => {
    const ranked = ["doc-1", ...RANKED, "fact-1"];
    const off = buildAnswerPrompt(QUESTION, ranked, CORPUS, OPTIONS);
    const on = buildAnswerPrompt(QUESTION, ranked, CORPUS, ON);
    const lines = memories(on.prompt).split("\n");
    const other = lines.indexOf("Other memories:");
    expect(other).toBe(lines.length - 3);
    // In their current order and format: the OFF prompt's lines for the same two items.
    const offLines = memories(off.prompt).split("\n");
    const offOther = offLines.filter((line) => line.includes("nurse") || line.includes("Denver guide"));
    expect(lines.slice(other + 1)).toStrictEqual(offOther);
    expect(on.contextIds).toHaveLength(ranked.length);
    expect([...on.contextIds].sort()).toStrictEqual([...ranked].sort());
    expect(on.contextIds.slice(-2)).toStrictEqual(off.contextIds.filter((id) => id === "fact-1" || id === "doc-1"));
    for (const item of CORPUS.filter((entry) => ranked.includes(entry.id))) {
      expect(on.prompt.split(item.text).length - 1).toBe(1);
    }
  });

  it("per-item event-time annotations and question offsets are unchanged inside groups", () => {
    const corpus = [...CORPUS, turn("s2-2", "s2", S2, "user", "Yesterday he also learned to stay.")];
    const ranked = [...RANKED, "s2-2"];
    for (const extra of [{ eventTimeResolution: "annotate" }, { eventTimeResolution: "phrase-only" }] as const) {
      const offLine = memories(buildAnswerPrompt(QUESTION, ranked, corpus, { ...OPTIONS, ...extra }).prompt)
        .split("\n").find((line) => line.includes("Yesterday"))!;
      const annotated = offLine.slice(`(${S2}) `.length);
      expect(annotated).not.toBe("Yesterday he also learned to stay.");
      const onLines = memories(buildAnswerPrompt(QUESTION, ranked, corpus, { ...ON, ...extra }).prompt).split("\n");
      expect(onLines).toContain(`User: ${annotated}`);
    }
    // The separate event-time field keeps its place ahead of the memory text.
    const field = { eventTimeResolution: "annotate", eventTimeLayout: "field" } as const;
    const offLine = memories(buildAnswerPrompt(QUESTION, ranked, corpus, { ...OPTIONS, ...field }).prompt)
      .split("\n").find((line) => line.includes("Yesterday"))!;
    const text = "Yesterday he also learned to stay.";
    const prefix = offLine.slice(`(${S2}) `.length, offLine.lastIndexOf(text));
    expect(prefix.length).toBeGreaterThan(0);
    expect(memories(buildAnswerPrompt(QUESTION, ranked, corpus, { ...ON, ...field }).prompt).split("\n"))
      .toContain(`${prefix}User: ${text}`);
  });

  it("a turn whose text already names its speaker is not labelled twice", () => {
    const corpus: MemoryEvalCorpusItem[] = [
      turn("c0", "D1", "1:56 pm on 8 May, 2023", "Caroline", "Caroline: I went hiking."),
      turn("c1", "D1", "1:56 pm on 8 May, 2023", "Mel", "Mel: Nice!")
    ];
    expect(memories(buildAnswerPrompt(QUESTION, ["c1", "c0"], corpus, ON).prompt)).toBe([
      "Memories, grouped by session, oldest session first:",
      "Session 1 — 1:56 pm on 8 May, 2023",
      "Caroline: I went hiking.",
      "Mel: Nice!"
    ].join("\n"));
  });

  it("sessionGroupedContext OFF, false, a string, inherited or a throwing accessor is byte-identical to omitted", () => {
    const get = vi.fn(() => { throw new Error("sessionGroupedContext getter ran"); });
    const variants: AnswerContextOptions[] = [
      { ...OPTIONS, sessionGroupedContext: false } as AnswerContextOptions,
      { ...OPTIONS, sessionGroupedContext: "true" } as unknown as AnswerContextOptions,
      Object.assign(Object.create({ sessionGroupedContext: true }), OPTIONS) as AnswerContextOptions,
      Object.defineProperty({ ...OPTIONS }, "sessionGroupedContext", { get, enumerable: true }) as AnswerContextOptions
    ];
    const omitted = JSON.stringify(buildAnswerPrompt(QUESTION, RANKED, CORPUS, OPTIONS));
    for (const options of variants) expect(JSON.stringify(buildAnswerPrompt(QUESTION, RANKED, CORPUS, options))).toBe(omitted);
    expect(get).not.toHaveBeenCalled();
    expect(JSON.stringify(buildAnswerPrompt(QUESTION, RANKED, CORPUS, ON))).not.toBe(omitted);
  });
});

// The runtime pack: raw conversation turns carry the producer-written source position.
const NOW = "2026-01-20T00:00:00.000Z";
function rawTurn(id: string, session: string, index: number, timestamp: string, role: "user" | "assistant", content: string): MemoryRecord {
  return {
    id, scope: "user", ownerId: "dana", kind: "episodic", content, tags: ["conversation"], importance: 0.3,
    createdAt: NOW, updatedAt: NOW,
    metadata: { source: {
      version: "conversation-raw/v1", conversationId: session, sessionId: session, turnIndex: index, turnId: `${session}:${index}`,
      speaker: role === "user" ? "dana" : "desk", role, timestamp, coordinateSystem: "stored-record",
      originalSpan: { start: 0, end: content.length }, participants: [{ id: "dana", name: "Dana" }, { id: "desk", name: "Desk" }]
    } }
  };
}
const RESULTS: MemorySearchResult[] = [
  rawTurn("b1", "b", 1, "2026-01-08T09:00:00.000Z", "assistant", "Great progress."),
  rawTurn("a0", "a", 0, "2026-01-01T10:00:00.000Z", "user", "I adopted a beagle named Max."),
  { id: "f1", scope: "user", ownerId: "dana", kind: "semantic", content: "Dana works as a nurse.", tags: [], importance: 0.5, createdAt: NOW, updatedAt: NOW } as MemoryRecord,
  rawTurn("b0", "b", 0, "2026-01-08T09:00:00.000Z", "user", "Max learned to sit.")
].map((record, index) => ({ record, score: 10 - index, reason: "match" }));

describe("sessionGroupedContext on the runtime context pack (opt-in)", () => {
  it("sessionGroupedContext OFF, false, a string, inherited or a throwing accessor is byte-identical to omitted", () => {
    for (const evidence of [false, true]) {
      const base = evidence ? { answerFromRecalledEvidence: true } : {};
      const render = (options: object) => {
        const pack = buildContextPack(RESULTS, options);
        return renderContextPack({ ...pack, generatedAt: NOW, version: { ...pack.version, generatedAt: NOW } });
      };
      const omitted = render(base);
      const get = vi.fn(() => { throw new Error("sessionGroupedContext getter ran"); });
      for (const options of [
        { ...base, sessionGroupedContext: false },
        { ...base, sessionGroupedContext: "true" },
        Object.assign(Object.create({ sessionGroupedContext: true }), base),
        Object.defineProperty({ ...base }, "sessionGroupedContext", { get, enumerable: true })
      ]) expect(render(options)).toBe(omitted);
      expect(get).not.toHaveBeenCalled();
      expect(render({ ...base, sessionGroupedContext: true })).not.toBe(omitted);
    }
  });

  it("a grouped pack is a different context version from the ungrouped one", () => {
    for (const evidence of [false, true]) {
      const base = evidence ? { answerFromRecalledEvidence: true } : {};
      const off = buildContextPack(RESULTS, base).version.id;
      expect(buildContextPack(RESULTS, { ...base, sessionGroupedContext: false }).version.id).toBe(off);
      expect(buildContextPack(RESULTS, { ...base, sessionGroupedContext: true }).version.id).not.toBe(off);
    }
  });

  it("groups the pack's raw turns by session, keeping each row's own format", () => {
    for (const evidence of [false, true]) {
      const base = evidence ? { answerFromRecalledEvidence: true } : {};
      const offLines = renderContextPack(buildContextPack(RESULTS, base)).split("\n");
      const pack = buildContextPack(RESULTS, { ...base, sessionGroupedContext: true });
      // Rendering only: the same entries in the same rank order.
      expect(pack.entries.map((entry) => entry.record.id)).toStrictEqual(["b1", "a0", "f1", "b0"]);
      const lines = renderContextPack(pack).split("\n");
      const row = (id: string, label: string, content: string) => {
        const offRow = offLines.find((line) => line.includes(`[mem:${id}]`))!;
        return `${offRow.slice(0, offRow.lastIndexOf(content))}${label}${content}${offRow.slice(offRow.lastIndexOf(content) + content.length)}`;
      };
      const start = lines.indexOf("Session 1 — 2026-01-01T10:00:00.000Z");
      expect(start).toBeGreaterThan(0);
      expect(lines.slice(start)).toStrictEqual([
        "Session 1 — 2026-01-01T10:00:00.000Z",
        row("a0", "User: ", "I adopted a beagle named Max."),
        "Session 2 — 2026-01-08T09:00:00.000Z",
        row("b0", "User: ", "Max learned to sit."),
        row("b1", "Assistant: ", "Great progress."),
        "Other memories:",
        row("f1", "", "Dana works as a nurse.")
      ]);
    }
  });
});
