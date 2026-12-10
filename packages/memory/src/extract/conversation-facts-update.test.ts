import { describe, expect, it, vi } from "vitest";
import { admitConversationFacts, conversationFactWindow, createConversationFactWriter, readConversationFactValidity } from "./conversation-facts.js";
import type { ConversationFactInput } from "./types.js";
import type { JsonObject, MemoryRecord } from "../types.js";

function input(timestamp: string | undefined = "2023-06-01"): ConversationFactInput {
  const content = "Bea lives in Elmport since 2023-05.";
  const record: MemoryRecord = { id: "raw", scope: "session", sessionId: "tenant", kind: "episodic", content,
    tags: [], importance: 0.3, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    metadata: { source: { version: "conversation-raw/v1", conversationId: "conversation-a", sessionId: "source",
      turnId: "turn", turnIndex: 0, speaker: "bea", role: "user", start: 0, end: content.length,
      ...(timestamp === undefined ? {} : { timestamp }), participants: [{ id: "bea", name: "Bea" }] } } };
  return conversationFactWindow([record], new AbortController().signal)!;
}
function admit(window = input(), overrides: Record<string, unknown> = {}) {
  const s = window.sources[0]!;
  return admitConversationFacts({ facts: [{ subject: "Bea", subjectId: "bea", relation: "  STATE:RESIDENCE.CITY  ", object: "Elmport",
    content: "Bea lives in Elmport since 2023-05.", kind: "semantic", assertionStatus: "asserted", negated: false, event: false,
    supports: [{ recordId: s.recordId, start: s.start, end: s.end, quote: s.content }],
    eventTime: { recordId: s.recordId, phrase: "2023-05" }, ...overrides }] }, window)[0]!;
}
function recordOf(fact = admit()): MemoryRecord {
  return { ...input().records[0]!, id: "fact", kind: fact.kind, content: fact.content, metadata: { source: fact.source, fact: fact.fact } };
}
describe("reported single-valued state admission", () => {
  it("adds a canonical slot without replacing the eight-component exact identity or evidence", () => {
    const a = admit(), b = admit(input(), { object: "Pinehaven", content: "Bea lives in Pinehaven since 2023-05." });
    expect(a.fact.validity).toEqual({ version: "conversation-fact-validity/v1", basis: "source-reported",
      subjectKey: '["conversation-a","participant","bea"]', attributeKey: "state:residence.city", valueKey: '["elmport",false]', validFrom: "2023-06-01T00:00:00.000Z" });
    expect(JSON.parse(a.canonicalKey)).toEqual(["conversation-fact/v1", '["conversation-a","participant","bea"]', "state:residence.city", "elmport", '["2023-05","month"]', "asserted", false, "semantic"]);
    expect(a.canonicalKey).not.toBe(b.canonicalKey);
    expect(a.fact.sourceRecordIds).toEqual(["raw"]);
    expect(a.fact.sourceSpans).toEqual([{ recordId: "raw", turnId: "turn", start: 0, end: input().sources[0]!.end, quote: input().sources[0]!.content }]);
    expect(a.fact.eventTime).toMatchObject({ value: "2023-05", anchor: "2023-06-01" });
    expect(a.content).toBe(input().sources[0]!.content);
  });
  it("uses source instants, validates dates before normalization, and never uses import time", () => {
    expect(readConversationFactValidity(recordOf(admit(input("2023-05-31T20:00:00-04:00"))))?.validFrom).toBe("2023-06-01T00:00:00.000Z");
    for (const stamp of ["2023-02-30", "2023-02-30T12:00:00", "2023-02-29T00:00:00Z", "2023-06-01T24:00:00Z", "junk"]) {
      expect(admit(input(stamp)).fact.validity).toBeUndefined();
    }
    // An offset-less stamp is read as UTC, as the event anchor reads it.
    expect(admit(input("2023-06-01T12:00:00")).fact.validity).toMatchObject({ validFrom: "2023-06-01T12:00:00.000Z" });
    const missing = input();
    const record = missing.records[0]!;
    const source = { ...(record.metadata!.source as JsonObject) };
    delete source.timestamp;
    const undated = conversationFactWindow([{ ...record, metadata: { source } }], missing.signal)!;
    expect(admit(undated).fact.validity).toBeUndefined();
  });
  it("requires explicit asserted participant state, without guessing ordinary predicates", () => {
    expect(admit(input(), { relation: "state:preference.favorite_drink", kind: "preference" }).fact.validity).toBeDefined();
    for (const overrides of [{ relation: "likes" }, { relation: "state:bad..key" }, { event: true },
      { assertionStatus: "planned", content: "Bea plans Elmport since 2023-05." },
      { assertionStatus: "uncertain", content: "Bea might live in Elmport since 2023-05." },
      { negated: true, content: "Bea does not live in Elmport since 2023-05." }]) {
      expect(admit(input(), overrides).fact.validity).toBeUndefined();
    }
  });
  it("gives an omitted subjectId that names the speaking participant the canonical participant slot", () => {
    expect(admit(input(), { subjectId: undefined }).fact.validity).toMatchObject({ subjectKey: '["conversation-a","participant","bea"]' });
  });
  it("keeps one bounded completion and the eight-fact cap", async () => {
    const complete = vi.fn(async (prompt: string) => { expect(prompt).toContain("state:"); expect(prompt.length).toBeLessThanOrEqual(8000); return '{"facts":[]}'; });
    await createConversationFactWriter({ complete })(input());
    expect(complete).toHaveBeenCalledTimes(1);
    const w = input();
    expect(w.sources.length).toBeLessThanOrEqual(8);
    expect(complete.mock.calls[0]![0]).not.toContain("supersededBy");
    const s = w.sources[0]!;
    const candidate = { subject: "Bea", subjectId: "bea", relation: "state:residence.city", object: "Elmport", content: s.content,
      kind: "semantic", assertionStatus: "asserted", negated: false, event: false,
      supports: [{ recordId: s.recordId, start: s.start, end: s.end, quote: s.content }] };
    expect(admitConversationFacts({ facts: Array.from({ length: 12 }, () => candidate) }, w)).toHaveLength(8);
    const record = w.records[0]!;
    const many = Array.from({ length: 12 }, (_, i) => ({ ...record, id: `raw-${i}`, metadata: { source: {
      ...record.metadata!.source as JsonObject, turnIndex: i, turnId: `turn-${i}` } } }));
    expect(conversationFactWindow(many, w.signal)!.sources.length).toBeLessThanOrEqual(8);
  });
  it("ignores malformed blocks and never executes validity accessors", () => {
    const r = recordOf(), fact = r.metadata!.fact as Record<string, unknown>, getter = vi.fn();
    const bad = { ...fact }; Object.defineProperty(bad, "validity", { get: getter });
    expect(readConversationFactValidity({ ...r, metadata: { fact: bad } } as MemoryRecord)).toBeUndefined();
    expect(getter).not.toHaveBeenCalled();
    for (const patch of [{ attributeKey: "state:other" }, { version: "unknown" },
      { validTo: "2023-07-01T00:00:00.000Z" },
      { validTo: "2023-07-01T00:00:00.000Z", supersededBy: r.id, closureReason: "update" }]) {
      expect(readConversationFactValidity({ ...r, metadata: { ...r.metadata, fact: { ...r.metadata!.fact as object, validity: { ...fact.validity as object, ...patch } } } } as MemoryRecord)).toBeUndefined();
    }
  });
});
