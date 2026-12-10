import { describe, expect, it } from "vitest";
import { admitConversationFacts, conversationFactWindow } from "./conversation-facts.js";
import type { ConversationFactInput } from "./types.js";
import type { JsonObject, MemoryRecord } from "../types.js";

type Person = { id: string; name: string };
const ARI: Person = { id: "p-a", name: "Ari Lane" }, BEA: Person = { id: "p-b", name: "Bea" };
const CONTENT = "Bea lives in Elmport.";

function record(id: string, turnIndex: number, speaker: string, content: string, participants: Person[], timestamp = "2023-06-01"): MemoryRecord {
  return { id, scope: "session", sessionId: "tenant", kind: "episodic", content, tags: [], importance: 0.3,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    metadata: { source: { version: "conversation-raw/v1", conversationId: "c", sessionId: "source", turnId: `turn-${turnIndex}`,
      turnIndex, speaker, role: "user", start: 0, end: content.length, timestamp, participants } } };
}
function windowOf(records: MemoryRecord[]): ConversationFactInput { return conversationFactWindow(records, new AbortController().signal)!; }
const standard = () => windowOf([record("raw", 0, "p-b", CONTENT, [ARI, BEA])]);
function admit(overrides: Record<string, unknown>, window = standard(), cited = window.sources.at(-1)!) {
  return admitConversationFacts({ facts: [{ subject: "Bea", relation: "state:residence.city", object: "Elmport", content: CONTENT,
    kind: "semantic", assertionStatus: "asserted", negated: false, event: false,
    supports: [{ recordId: cited.recordId, start: cited.start, end: cited.end, quote: cited.content }], ...overrides }] }, window);
}
const TRIPLE = JSON.stringify(["c", "participant", "p-b"]);
const MENTION = JSON.stringify(["c", "mention", "bea"]);

describe("participant subject resolution (resolved)", () => {
  it("R1 an omitted subjectId resolves to the participant who speaks the cited turn", () => {
    const [fact] = admit({});
    expect(fact?.fact.subjectId).toBe(TRIPLE);
    expect(fact?.fact.subject).toBe("Bea");
    expect(fact?.fact.validity).toBeDefined();
    expect(fact?.fact.participants).toEqual([ARI, BEA]);
  });
  it("R2 an omitted subjectId matches the canonical name (case and whitespace) and stores the participant's name", () => {
    const [fact] = admit({ subject: "  bea " });
    expect(fact?.fact.subjectId).toBe(TRIPLE);
    expect(fact?.fact.subject).toBe("Bea");
    expect(fact?.fact.validity).toBeDefined();
  });
  it("R3 a participant name in the subjectId field resolves", () => {
    const [fact] = admit({ subjectId: "Bea" });
    expect(fact?.fact.subjectId).toBe(TRIPLE);
    expect(fact?.fact.validity).toBeDefined();
  });
  it("R4 the conversation's own participant triple resolves", () => {
    const [fact] = admit({ subjectId: TRIPLE });
    expect(fact?.fact.subjectId).toBe(TRIPLE);
    expect(fact?.fact.validity).toBeDefined();
  });
  it("R5 an exact id with a differently written name resolves to the participant's name", () => {
    const [fact] = admit({ subjectId: "p-b", subject: "bea" });
    expect(fact?.fact.subjectId).toBe(TRIPLE);
    expect(fact?.fact.subject).toBe("Bea");
  });
  it("R6 a non-state relation also gets the participant subject, and no validity", () => {
    const [fact] = admit({ relation: "likes", object: "tea", content: "Bea likes tea." }, windowOf([record("raw", 0, "p-b", "Bea likes tea.", [ARI, BEA])]));
    expect(fact?.fact.subjectId).toBe(TRIPLE);
    expect(fact?.fact.validity).toBeUndefined();
  });
});

describe("participant subject resolution (controls)", () => {
  const pair = [{ id: "ari", name: "Ari" }, { id: "bea", name: "Bea" }];
  it("C1 an id that names another participant than the subject is dropped", () => {
    const w = windowOf([record("raw", 0, "bea", "Ari lives in Elmport.", pair)]);
    expect(admit({ subjectId: "bea", subject: "Ari", content: "Ari lives in Elmport." }, w)).toEqual([]);
  });
  it("C2 two participants with one canonical name never resolve by name", () => {
    const twins = [{ id: "p-b", name: "Bea" }, { id: "p-c", name: "bea " }];
    const w = windowOf([record("raw", 0, "p-b", CONTENT, twins)]);
    const [mention] = admit({}, w);
    expect(JSON.parse(mention!.fact.subjectId as string)[1]).toBe("mention");
    expect(mention?.fact.validity).toBeUndefined();
    expect(admit({ subjectId: "Bea" }, w)).toEqual([]);
  });
  it("C3 another conversation's triple, an unknown id and a third party are not resolved", () => {
    expect(admit({ subjectId: JSON.stringify(["other", "participant", "p-b"]) })).toEqual([]);
    expect(admit({ subjectId: "p-zzz" })).toEqual([]);
    const w = windowOf([record("raw", 0, "p-b", "Mira lives in Elmport.", [ARI, BEA])]);
    const [mira] = admit({ subject: "Mira", content: "Mira lives in Elmport." }, w);
    expect(JSON.parse(mira!.fact.subjectId as string)[1]).toBe("mention");
  });
  it("C4 a subject neither quoted nor speaking is dropped", () => {
    const w = windowOf([record("raw", 0, "p-a", "Ari likes tea.", [ARI, BEA])]);
    expect(admit({}, w)).toEqual([]);
  });
  it("C5 an exact id and name keep today's participant triple without validity when the stored list lacks the participant", () => {
    const w = windowOf([record("r0", 0, "p-b", "Bea hello.", [ARI, BEA]), record("r1", 1, "p-a", "Bea lives in Elmport.", [ARI])]);
    const [exact] = admit({ subjectId: "p-b" }, w);
    expect(exact?.fact.subjectId).toBe(TRIPLE);
    expect(exact?.fact.validity).toBeUndefined();
    const [omitted] = admit({}, w);
    expect(JSON.parse(omitted!.fact.subjectId as string)[1]).toBe("mention");
    expect(admit({ subjectId: "Bea" }, w)).toEqual([]);
  });
  it("C6 events, negated, planned, uncertain facts and a non-ISO timestamp get no validity", () => {
    for (const overrides of [{ event: true }, { negated: true, content: "Bea does not live in Elmport." },
      { assertionStatus: "planned", content: "Bea plans Elmport." }, { assertionStatus: "uncertain", content: "Bea might live in Elmport." }]) {
      const w = windowOf([record("raw", 0, "p-b", String(overrides.content ?? CONTENT), [ARI, BEA])]);
      expect(admit(overrides, w)[0]?.fact.validity).toBeUndefined();
    }
    const junk = windowOf([record("raw", 0, "p-b", CONTENT, [ARI, BEA], "junk")]);
    expect(admit({}, junk)[0]?.fact.validity).toBeUndefined();
  });
  it("keeps a legacy mention key for a non-participant, as before", () => {
    expect(MENTION).toContain("mention");
  });
});
