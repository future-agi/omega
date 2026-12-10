import { describe, expect, it, vi } from "vitest";
import { admitConversationFacts, buildConversationFactValidity, conversationFactSourceInstant, conversationFactWindow,
  createConversationFactWriter } from "./conversation-facts.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { readConversationFactValidity } from "./conversation-facts.js";
import { ingestMemoryConversation, type MemoryConversationStore } from "../ingest/pipeline.js";
import type { ConversationFactWriter } from "./types.js";
import type { MemoryConversation } from "../ingest/types.js";
import type { ConversationFactInput } from "./types.js";
import type { MemoryRecord } from "../types.js";

const CONTENT = "Bea lives in Elmport.";
function windowAt(timestamp: string, people = [{ id: "bea", name: "Bea" }]): ConversationFactInput {
  const record: MemoryRecord = { id: "raw", scope: "session", sessionId: "tenant", kind: "episodic", content: CONTENT, tags: [], importance: 0.3,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    metadata: { source: { version: "conversation-raw/v1", conversationId: "c", sessionId: "s", turnId: "t", turnIndex: 0, speaker: "bea",
      role: "user", start: 0, end: CONTENT.length, timestamp, participants: people } } };
  return conversationFactWindow([record], new AbortController().signal)!;
}
function admit(timestamp: string, overrides: Record<string, unknown> = {}, people?: { id: string; name: string }[]) {
  const w = windowAt(timestamp, people), s = w.sources[0]!;
  return admitConversationFacts({ facts: [{ subject: "Bea", subjectId: "bea", relation: "state:residence.city", object: "Elmport", content: CONTENT,
    kind: "semantic", assertionStatus: "asserted", negated: false, event: false,
    supports: [{ recordId: s.recordId, start: s.start, end: s.end, quote: s.content }], ...overrides }] }, w)[0]!;
}

describe("conversation fact validity reads the stamp forms the event anchor reads", () => {
  it("slots a state fact stamped in LoCoMo style", () => {
    expect(admit("1:56 pm on 8 May, 2023").fact.validity).toMatchObject({ validFrom: "2023-05-08T13:56:00.000Z" });
  });
  it("slots a state fact stamped in ISO without an offset, read as UTC", () => {
    expect(admit("2023-05-08T13:56:00").fact.validity).toMatchObject({ validFrom: "2023-05-08T13:56:00.000Z" });
  });
  it("slots a state fact stamped with a slashed date", () => {
    expect(admit("2023/05/08").fact.validity).toMatchObject({ validFrom: "2023-05-08T00:00:00.000Z" });
  });
  it("refuses an impossible calendar date in every form", () => {
    for (const stamp of ["31 February 2023", "1:56 pm on 31 February, 2023", "2023/02/30", "2023-02-30T10:00:00", "2023-02-29T00:00:00Z"]) {
      expect(conversationFactSourceInstant(stamp), stamp).toBeUndefined();
      expect(admit(stamp).fact.validity, stamp).toBeUndefined();
    }
  });
  it("keeps the ISO forms it accepted before, with offsets and Z, unchanged", () => {
    expect(conversationFactSourceInstant("2023-05-31T20:00:00-04:00")).toBe("2023-06-01T00:00:00.000Z");
    expect(conversationFactSourceInstant("2023-05-08")).toBe("2023-05-08T00:00:00.000Z");
    expect(conversationFactSourceInstant("2023-05-08T13:56:00.5Z")).toBe("2023-05-08T13:56:00.500Z");
    expect(conversationFactSourceInstant("2023-06-01T24:00:00Z")).toBeUndefined();
    expect(conversationFactSourceInstant(undefined)).toBeUndefined();
  });
});

describe("two sessions with LoCoMo-style stamps close the earlier state", () => {
  const conversation = (city: string, stamp: string, index: number): MemoryConversation => ({ conversationId: "c", sessionId: `s${index}`,
    binding: { scope: "user", ownerId: "o", orgId: "g", workspaceId: "w", agentId: "a", sessionId: "tenant" },
    participants: [{ id: "bea", name: "Bea" }],
    turns: [{ turnId: `t${index}`, turnIndex: index, speaker: "bea", role: "user", content: `Bea moved to ${city}.`, timestamp: stamp }] });
  const writer = (city: string): ConversationFactWriter => async (input) => { const s = input.sources.at(-1)!; return { facts: [{ subject: "Bea",
    subjectId: "bea", relation: "state:residence.city", object: city, content: `Bea moved to ${city}.`, kind: "semantic", assertionStatus: "asserted",
    event: false, negated: false, supports: [{ recordId: s.recordId, start: s.start, end: s.end, quote: s.content }] }] }; };
  it("closes the first residence with closureReason update at the later session's instant", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, graph: false, lexical: false, writeGate: false });
    await ingestMemoryConversation(conversation("Elmport", "1:56 pm on 8 May, 2023", 0), { store, factWriter: writer("Elmport"), writeGate: false });
    await ingestMemoryConversation(conversation("Pinehaven", "9:30 am on 2 June, 2023", 1), { store, factWriter: writer("Pinehaven"), writeGate: false });
    const port: MemoryConversationStore = store;
    const rows = (await port.list()).filter((r) => r.metadata?.fact !== undefined)
      .map((r) => readConversationFactValidity(r)).filter((v) => v !== undefined)
      .sort((a, b) => a!.validFrom.localeCompare(b!.validFrom));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ validFrom: "2023-05-08T13:56:00.000Z", validTo: "2023-06-02T09:30:00.000Z", closureReason: "update" });
    expect(rows[1]?.validTo).toBeUndefined();
  });
});

describe("participant gates for a state fact slot (controls)", () => {
  it("slots a fact whose writer subject differs from the participant name only by case and whitespace", () => {
    const fact = admit("2023-05-08", { subject: "  bea ", subjectId: undefined });
    expect(fact.fact.subject).toBe("Bea");
    expect(fact.fact.validity).toMatchObject({ subjectKey: '["c","participant","bea"]' });
  });
  const base = () => { const f = admit("2023-05-08"); return { fact: { ...f.fact }, source: f.source }; };
  it("requires subjectId to be exactly the conversation's participant triple", () => {
    const { fact, source } = base();
    expect(buildConversationFactValidity("semantic", fact, source)).toBeDefined();
    for (const subjectId of ['["c","mention","bea"]', '["other","participant","bea"]', '["c", "participant", "bea"]', "bea"]) {
      expect(buildConversationFactValidity("semantic", { ...fact, subjectId }, source), subjectId).toBeUndefined();
    }
  });
  it("requires the fact to carry participants", () => {
    const { fact, source } = base();
    expect(buildConversationFactValidity("semantic", { ...fact, participants: [] }, source)).toBeUndefined();
    const { participants: _drop, ...without } = fact;
    expect(buildConversationFactValidity("semantic", without, source)).toBeUndefined();
  });
  it("requires a participant name to equal the fact subject", () => {
    const { fact, source } = base();
    expect(buildConversationFactValidity("semantic", { ...fact, subject: "Caroline" }, source)).toBeUndefined();
  });
});

describe("fact-writer prompt state vocabulary", () => {
  it("names the common mutually-exclusive personal states", async () => {
    const complete = vi.fn(async (_prompt: string) => '{"facts":[]}');
    await createConversationFactWriter({ complete })(windowAt("2023-05-08"));
    const prompt = complete.mock.calls[0]![0];
    for (const key of ["state:relationship.status", "state:relationship.partner", "state:residence.country", "state:education.current_school",
      "state:pet.name", "state:health.current_condition", "state:residence.city", "state:profile.birth_year"]) expect(prompt, key).toContain(key);
    expect(prompt).toContain("Concurrent homes/jobs/favorites");
    expect(prompt.length).toBeLessThanOrEqual(8000);
  });
});
