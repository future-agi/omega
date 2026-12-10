import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { createConversationFactWriter, conversationFactWindow } from "../extract/conversation-facts.js";
import { ingestMemoryConversation, writeAcceptedConversationFacts } from "./pipeline.js";
import type { MemoryConversation, ConversationFactWriter, ConversationFactInput } from "./index.js";

const recipe: MemoryConversation = {
  conversationId: "conversation-a", sessionId: "source-session", binding: { scope: "session", sessionId: "tenant-session" },
  participants: [{ id: "ari", name: "Ari" }, { id: "bea", name: "Bea" }],
  turns: [
    { turnId: "q", turnIndex: 0, speaker: "ari", role: "user", timestamp: "2023-10-04T12:00:00Z", content: "Bea, did you mail the recipe?" },
    { turnId: "a", turnIndex: 1, speaker: "bea", role: "user", timestamp: "2023-10-04T12:00:01Z", content: "Yes, I mailed it yesterday." }
  ]
};
function proposal(input: ConversationFactInput, overrides: Record<string, unknown> = {}): unknown {
  return { facts: [{ subject: "Bea", subjectId: "bea", relation: "mailed", object: "the recipe", kind: "semantic",
    content: "Bea mailed the recipe yesterday.", assertionStatus: "completed", negated: false, event: true,
    supports: input.sources.map((s) => ({ recordId: s.recordId, start: s.start, end: s.end, quote: s.content })),
    eventTime: { recordId: input.sources.at(-1)!.recordId, phrase: "yesterday" }, ...overrides }] };
}
const writer: ConversationFactWriter = async (input) => proposal(input);
const facts = async (store: InMemoryMemoryStore) => (await store.list()).filter((r) => r.metadata?.fact !== undefined);

describe("source-linked conversation materialization", () => {
  it("retains raw bytes and makes normalized fact content searchable, with only contributing spans", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: true });
    const input: MemoryConversation = { ...recipe, turns: [...recipe.turns, { turnId: "noise", turnIndex: 2, speaker: "ari", role: "user", content: "The clouds are grey." }] };
    const receipt = await ingestMemoryConversation(input, { store, factWriter: async (window) => proposal({ ...window, sources: window.sources.slice(0, 2) }) });
    expect(receipt.rawRecords.map((r) => r.content)).toEqual(input.turns.map((t) => t.content));
    expect(receipt.factRecords).toHaveLength(1);
    const fact = receipt.factRecords[0]!;
    expect(fact.content).toBe("Bea mailed the recipe 3 October 2023.");
    expect(fact.kind).toBe("semantic");
    expect(fact.metadata?.fact).toMatchObject({ assertionStatus: "completed", sourceRecordIds: receipt.rawRecords.slice(0, 2).map((r) => r.id), sourceTurnIds: ["q", "a"], eventTime: { value: "2023-10-03", granularity: "day", phrase: "yesterday", anchor: "2023-10-04T12:00:01Z" } });
    expect(fact.metadata?.source).toMatchObject({ conversationId: "conversation-a", sessionId: "source-session", turnIndex: 1 });
    const found = await store.search({ text: "recipe", scopes: ["session"], sessionId: "tenant-session", limit: 10 });
    expect(found.some((r) => r.record.id === fact.id && r.record.content === fact.content)).toBe(true);
    expect(found.some((r) => r.record.id === receipt.rawRecords[0]!.id)).toBe(true);
  });

  it("is idempotent on repeated imports and unions exact duplicate support without merging distinct dates", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const first = await ingestMemoryConversation(recipe, { store, factWriter: writer });
    await ingestMemoryConversation(recipe, { store, factWriter: writer });
    expect(await store.list()).toHaveLength(3);
    const remove = vi.spyOn(store, "delete");
    const next = { ...recipe, turns: [{ ...recipe.turns[1]!, turnId: "again", turnIndex: 2 }] };
    const union = await ingestMemoryConversation(next, { store, factWriter: writer });
    expect(union.factRecords.map((r) => r.id)).toEqual(first.factRecords.map((r) => r.id));
    expect(remove).not.toHaveBeenCalled();
    expect(await facts(store)).toHaveLength(1);
    expect((await facts(store))[0]!.metadata?.fact).toMatchObject({ sourceTurnIds: ["q", "a", "again"] });
    await ingestMemoryConversation({ ...recipe, turns: [{ ...recipe.turns[1]!, turnId: "later", turnIndex: 3, timestamp: "2023-10-06T12:00:00Z" }] }, { store, factWriter: writer });
    expect(await facts(store)).toHaveLength(2);
  });

  it("keeps the first eight supports of fifty identical facts without dropping raw turns or changing the fact ID", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const rawIds: string[] = [];
    let firstFactId: string | undefined;
    const preference: ConversationFactWriter = async (window) => {
      const source = window.sources.at(-1)!;
      return { facts: [{ subject: "Bea", subjectId: "bea", relation: "likes", object: "tea",
        content: "Bea likes tea.", kind: "preference", assertionStatus: "asserted", negated: false, event: false,
        supports: [{ recordId: source.recordId, start: source.start, end: source.end, quote: source.content }] }] };
    };
    for (let turnIndex = 0; turnIndex < 50; turnIndex++) {
      const receipt = await ingestMemoryConversation({ ...recipe, turns: [{
        turnId: `repeat-${turnIndex}`, turnIndex, speaker: "bea", role: "user", content: "I like tea."
      }] }, { store, factWriter: preference });
      rawIds.push(receipt.rawRecords[0]!.id);
      firstFactId ??= receipt.factRecords[0]!.id;
    }
    const stored = await facts(store);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.id).toBe(firstFactId);
    expect(stored[0]!.metadata?.fact).toMatchObject({
      sourceRecordIds: rawIds.slice(0, 8),
      sourceTurnIds: Array.from({ length: 8 }, (_, index) => `repeat-${index}`),
      sourceSpans: rawIds.slice(0, 8).map((recordId, index) => ({ recordId, turnId: `repeat-${index}`,
        start: 0, end: "I like tea.".length, quote: "I like tea." }))
    });
    expect(await store.list()).toHaveLength(51);
    // Replaying an import after the cap is full must not churn the retained subset or duplicate it.
    await ingestMemoryConversation({ ...recipe, turns: [{ turnId: "repeat-49", turnIndex: 49,
      speaker: "bea", role: "user", content: "I like tea." }] }, { store, factWriter: preference });
    expect(await facts(store)).toEqual(stored);
    expect(await store.list()).toHaveLength(51);
  });

  it("keeps the existing fact when a host supplies no metadata-update capability", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const first = await ingestMemoryConversation(recipe, { store, factWriter: writer });
    const port = { put: store.put.bind(store), list: store.list.bind(store), delete: store.delete.bind(store) };
    const next = { ...recipe, turns: [{ ...recipe.turns[1]!, turnId: "again", turnIndex: 2 }] };
    const second = await ingestMemoryConversation(next, { store: port, factWriter: writer });
    expect(second.rawRecords).toHaveLength(1);
    expect(second.factRecords).toEqual([]);
    expect((await facts(store)).map((r) => r.id)).toEqual(first.factRecords.map((r) => r.id));
    expect((await facts(store))[0]!.metadata?.fact).toMatchObject({ sourceTurnIds: ["q", "a"] });
  });

  it("returns only live derived IDs when same-key proposals union different supports in one call", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const input: MemoryConversation = { ...recipe, turns: [0, 1].map((turnIndex) => ({
      turnId: `preference-${turnIndex}`, turnIndex, speaker: "bea", role: "user" as const, content: "I like tea."
    })) };
    const receipt = await ingestMemoryConversation(input, { store, factWriter: async (window) => ({ facts: window.sources.map((s) => ({
      subject: "Bea", subjectId: "bea", relation: "likes", object: "tea", content: "Bea likes tea.",
      kind: "preference", assertionStatus: "asserted", negated: false, event: false,
      supports: [{ recordId: s.recordId, start: s.start, end: s.end, quote: s.content }]
    })) }) });
    const storedFacts = await facts(store);
    expect(storedFacts).toHaveLength(1);
    expect(receipt.factRecords.map((r) => r.id)).toEqual(storedFacts.map((r) => r.id));
    expect(receipt.factRecords[0]!.metadata?.fact).toMatchObject({
      sourceRecordIds: receipt.rawRecords.map((r) => r.id), sourceTurnIds: ["preference-0", "preference-1"],
      sourceSpans: receipt.rawRecords.map((r, i) => ({ recordId: r.id, turnId: `preference-${i}`, start: 0, end: r.content.length, quote: r.content }))
    });
    expect(await store.list()).toHaveLength(3);
  });

  it.each(["default", "store-only"] as const)("cites accepted masked text with the real %s gate without retaining the masked value", async (screen) => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: true });
    const original = "Contact me at bea@example.test. I like tea.";
    const input: MemoryConversation = { ...recipe, turns: [{ turnId: "masked", turnIndex: 0, speaker: "bea", role: "user", start: 80, content: original }] };
    const callback = vi.fn(async (window: ConversationFactInput) => {
      const source = window.sources[0]!;
      const quote = "I like tea.";
      const start = source.content.indexOf(quote);
      return { facts: [{ subject: "Bea", subjectId: "bea", relation: "likes", object: "tea", content: "Bea likes tea.",
        kind: "preference", assertionStatus: "asserted", negated: false, event: false,
        supports: [{ recordId: source.recordId, start, end: start + quote.length, quote }] }] };
    });
    const receipt = await ingestMemoryConversation(input, { store, factWriter: callback, ...(screen === "store-only" ? { writeGate: false as const } : {}) });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(receipt.rawRecords).toHaveLength(1);
    const raw = receipt.rawRecords[0]!;
    expect(raw.content).not.toContain("bea@example.test");
    expect(raw.content.length).not.toBe(original.length);
    expect(raw.content).toContain("I like tea.");
    expect(raw.metadata?.source).toMatchObject({ coordinateSystem: "stored-record", originalSpan: { start: 80, end: 80 + original.length } });
    expect(callback.mock.calls[0]![0].sources[0]).toMatchObject({ start: 0, end: raw.content.length, content: raw.content,
      coordinateSystem: "stored-record", originalSpan: { start: 80, end: 80 + original.length } });
    expect(receipt.factRecords).toHaveLength(1);
    const fact = receipt.factRecords[0]!;
    expect(fact.content).toBe("Bea likes tea.");
    const start = raw.content.indexOf("I like tea.");
    expect(fact.metadata?.fact).toMatchObject({ sourceSpans: [{ recordId: raw.id, start, end: start + "I like tea.".length,
      quote: "I like tea.", coordinateSystem: "stored-record" }] });
    expect(JSON.stringify(await store.list())).not.toContain("bea@example.test");
    const found = await store.search({ text: "tea", scopes: ["session"], sessionId: "tenant-session", limit: 10 });
    expect(found.some((r) => r.record.id === raw.id)).toBe(true);
    expect(found.some((r) => r.record.id === fact.id)).toBe(true);
  });

  it("scopes matching names by conversation and refuses implicit widening of bindings", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    await ingestMemoryConversation(recipe, { store, factWriter: writer });
    await ingestMemoryConversation({ ...recipe, conversationId: "conversation-b" }, { store, factWriter: writer });
    const stored = await facts(store);
    expect(stored).toHaveLength(2);
    expect(stored[0]!.metadata?.fact).not.toMatchObject({ subjectId: (stored[1]!.metadata?.fact as { subjectId: string }).subjectId });
    expect(stored.every((r) => r.scope === "session" && r.sessionId === "tenant-session")).toBe(true);
    await expect(ingestMemoryConversation({ ...recipe, binding: { scope: "user" } }, { store, factWriter: writer })).rejects.toThrow();
    const user = await ingestMemoryConversation({ ...recipe, binding: { scope: "user", ownerId: "host-owner" } }, { store, factWriter: writer });
    expect(user.factRecords[0]).toMatchObject({ scope: "user", ownerId: "host-owner" });
  });

  it("keeps negative preferences, corrections and uncertain dates distinct", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const input: MemoryConversation = { ...recipe, turns: [{ turnId: "p", turnIndex: 0, speaker: "bea", role: "user", timestamp: "2023-10-04", content: "I do not like tea. Correction: I like coffee. I may travel someday." }] };
    await ingestMemoryConversation(input, { store, factWriter: async (window) => {
      const supports = [{ recordId: window.sources[0]!.recordId, start: 0, end: window.sources[0]!.content.length, quote: window.sources[0]!.content }];
      return { facts: [
        { subject: "Bea", subjectId: "bea", relation: "likes", object: "tea", content: "Bea does not like tea.", kind: "preference", assertionStatus: "negated", negated: true, event: false, supports },
        { subject: "Bea", subjectId: "bea", relation: "likes", object: "coffee", content: "Bea corrected her preference: Bea likes coffee.", kind: "preference", assertionStatus: "corrected", negated: false, event: false, supports },
        { subject: "Bea", subjectId: "bea", relation: "travel", object: "unspecified destination", content: "Bea may travel someday.", kind: "semantic", assertionStatus: "uncertain", negated: false, event: true, supports, eventTime: { recordId: window.sources[0]!.recordId, phrase: "someday" } }
      ] };
    } });
    expect(await facts(store)).toHaveLength(3);
    expect((await facts(store))[2]!.metadata?.fact).toMatchObject({ eventTime: { value: null, granularity: "unresolved", phrase: "someday" } });
    expect((await facts(store)).map((r) => r.content).join(" ")).not.toContain("2026");
  });

  it("rejects fabricated spans and assistant-only claims, and never re-extracts derived records", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const raw = await ingestMemoryConversation(recipe, { store });
    const bad: ConversationFactWriter = async (input) => proposal(input, { supports: [{ recordId: input.sources[0]!.recordId, start: 0, end: 3, quote: "wrong" }] });
    expect(await writeAcceptedConversationFacts(raw.rawRecords, { store, factWriter: bad })).toEqual([]);
    const assistant = await ingestMemoryConversation({ ...recipe, conversationId: "assistant-only", turns: recipe.turns.map((t) => ({ ...t, role: "assistant" as const })) }, { store, factWriter: writer });
    expect(assistant.factRecords).toEqual([]);
    const derived = await writeAcceptedConversationFacts(raw.rawRecords, { store, factWriter: writer });
    expect(derived).toHaveLength(1);
    const spy = vi.fn(writer);
    expect(await writeAcceptedConversationFacts(derived, { store, factWriter: spy })).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("caps one call at eight turns, eight facts and about two thousand estimated input tokens", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    let prompt = "";
    const complete = vi.fn(async (value: string) => { prompt = value; return '{"facts":[]}'; });
    const turns = Array.from({ length: 12 }, (_, i) => ({ ...recipe.turns[0]!, turnId: `turn-${i}`, turnIndex: i }));
    const receipt = await ingestMemoryConversation({ ...recipe, turns }, { store, factWriter: createConversationFactWriter({ complete }), factWindows: undefined }); // W-ON-1: factWindows defaults to "all"; pin the single newest window this test caps
    expect(complete).toHaveBeenCalledTimes(1);
    expect(prompt.length).toBeLessThanOrEqual(8000);
    const window = conversationFactWindow(receipt.rawRecords, new AbortController().signal)!;
    expect(window.sources).toHaveLength(8);
    expect(window).not.toHaveProperty("query");
    expect(window).not.toHaveProperty("gold");
    expect(window.sources[0]!.turnIndex).toBe(4);
  });

  it("preserves original import positions separately from stored citations and leaves raw success intact on failure", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const shifted = { ...recipe, turns: recipe.turns.map((t) => ({ ...t, start: 80 })) };
    const raw = await ingestMemoryConversation(shifted, { store, factWriter: async () => { throw new Error("unavailable"); } });
    expect(raw.rawRecords).toHaveLength(2);
    for (const [index, record] of raw.rawRecords.entries()) {
      expect(record.metadata?.source).toMatchObject({ coordinateSystem: "stored-record",
        originalSpan: { start: 80, end: 80 + recipe.turns[index]!.content.length } });
    }
    const enriched = await writeAcceptedConversationFacts(raw.rawRecords, { store, factWriter: writer });
    expect(enriched[0]!.metadata?.fact).toMatchObject({ sourceSpans: [
      { recordId: raw.rawRecords[0]!.id, start: 0, end: recipe.turns[0]!.content.length, coordinateSystem: "stored-record" },
      { recordId: raw.rawRecords[1]!.id, start: 0, end: recipe.turns[1]!.content.length, coordinateSystem: "stored-record" }
    ] });
  });

  it("keeps strict source-offset validation for legacy raw records without a stored-coordinate marker", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const records = await Promise.all(recipe.turns.map((turn) => store.put({
      ...recipe.binding, kind: "episodic", content: turn.content, tags: ["conversation"], importance: 0.3, metadata: { source: {
        version: "conversation-raw/v1", conversationId: recipe.conversationId, sessionId: recipe.sessionId,
        turnId: turn.turnId, turnIndex: turn.turnIndex, speaker: turn.speaker, role: turn.role, timestamp: turn.timestamp!,
        start: 80, end: 80 + turn.content.length, participants: recipe.participants.map((p) => ({ ...p }))
      } }
    })));
    const window = conversationFactWindow(records, new AbortController().signal)!;
    expect(window.sources.map((s) => s.start)).toEqual([80, 80]);
    const enriched = await writeAcceptedConversationFacts(records, { store, factWriter: writer });
    expect(enriched).toHaveLength(1);
    expect(enriched[0]!.metadata?.fact).toMatchObject({ sourceSpans: records.map((r) => ({ recordId: r.id, start: 80, end: 80 + r.content.length })) });
    const stale = { ...records[0]!, content: "changed length" };
    expect(conversationFactWindow([stale], new AbortController().signal)).toBeUndefined();
    const unknown = { ...records[0]!, metadata: { source: { ...(records[0]!.metadata!.source as object), coordinateSystem: "unknown" } } };
    expect(conversationFactWindow([unknown], new AbortController().signal)).toBeUndefined();
  });
});
