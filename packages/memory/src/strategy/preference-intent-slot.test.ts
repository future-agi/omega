import { describe, expect, it } from "vitest";
import { buildConversationFactValidity, CONVERSATION_FACT_VERSION, conversationFactValidityJson } from "../extract/conversation-facts.js";
import { InMemoryMemoryStore, searchMemoryRecords } from "../stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";
import { fuseMemoryPreferenceIntent, memoryPreferenceSlotReserved } from "./preference-intent.js";

// Synthetic contract fixtures only; these are not benchmark questions or accuracy evidence.
const NOW = "2026-03-01T12:00:00.000Z";
const QUESTION = "Can you suggest a place for dinner tonight?";
const ON: MemoryRetrievalPolicy = { preferenceIntent: true };

type Role = "user" | "assistant";

function record(id: string, content: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id, scope: "user", ownerId: "ana", kind: "episodic", content, tags: [], importance: 0.5,
    createdAt: NOW, updatedAt: NOW, ...extra
  };
}

function turn(id: string, content: string, role: Role, speaker: string, index: number, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return record(id, content, {
    metadata: { source: {
      version: "conversation-raw/v1", conversationId: "chat-1", sessionId: "chat-1", turnIndex: index,
      turnId: `t${index}`, speaker, role, coordinateSystem: "stored-record",
      originalSpan: { start: 0, end: content.length },
      participants: [{ id: "ana", name: "Ana" }, { id: "guide", name: "Guide" }, { id: "bo", name: "Bo" }]
    } },
    ...extra
  });
}

/** A conversation-fact preference of Ana's built with the real validity builder; `closed` ends it by a correction. */
function statedPreference(id: string, content: string, object: string, validFrom: string, closed?: { validTo: string; supersededBy: string }): MemoryRecord {
  const source = { conversationId: "chat-f", sessionId: `s-${id}`, timestamp: validFrom };
  const fact = { version: CONVERSATION_FACT_VERSION, subjectId: JSON.stringify(["chat-f", "participant", "ana"]), subject: "Ana",
    relation: "state:drink", object, event: false, negated: false, assertionStatus: "asserted", participants: [{ id: "ana", name: "Ana" }] };
  const validity = conversationFactValidityJson({ ...buildConversationFactValidity("preference", fact, source)!,
    ...(closed === undefined ? {} : { ...closed, closureReason: "correction" as const }) });
  return record(id, content, { kind: "preference", createdAt: validFrom, updatedAt: validFrom, metadata: { source, fact: { ...fact, validity } } });
}

// Eight unrelated records that each repeat the question's words, so the base window fills with them.
const DISTRACTORS = [
  record("d1", "The place for dinner tonight was fully booked."),
  record("d2", "A place for dinner tonight needs a reservation."),
  record("d3", "Dinner tonight at the place by the pier ran late."),
  record("d4", "The place for dinner tonight is across the river."),
  record("d5", "Dinner tonight, a place for the whole team."),
  record("d6", "That place serves dinner tonight and tomorrow."),
  record("d7", "Tonight the place for dinner closes early."),
  record("d8", "Is the place open for dinner tonight?")
];
// A preference with no word in common with the question's topic words (place, dinner, tonight).
const VEGETARIAN = record("veg", "I'm vegetarian.", { kind: "preference" });

function search(text: string, records: MemoryRecord[], retrieval: MemoryRetrievalPolicy | undefined, limit = 5, ownerId: string | null = "ana", scope = "user") {
  const query: MemoryQuery = {
    text, scopes: [scope as "user"], limit, now: NOW,
    ...(scope === "workspace" ? { workspaceId: "w" } : {}),
    ...(scope === "org" ? { orgId: "o" } : {}),
    ...(ownerId === null ? {} : { ownerId }),
    ...(retrieval === undefined ? {} : { retrieval })
  };
  return searchMemoryRecords(records, query);
}

/** The rows without the planner's explanation, which names the cue whenever the flag is on. */
const bare = (results: readonly MemorySearchResult[]) => JSON.stringify(results.map(({ strategy: _strategy, ...rest }) => rest));
const ids = (results: readonly MemorySearchResult[]) => results.map((result) => result.record.id);

describe("preference-intent reserved slot", () => {
  it("S1: a preference sharing no topic word is served in the lowest position and counted", () => {
    const records = [...DISTRACTORS, VEGETARIAN];
    const without = search(QUESTION, records, { preferenceIntent: false });
    expect(without).toHaveLength(5);
    expect(ids(without)).not.toContain("veg");
    expect(memoryPreferenceSlotReserved(without)).toBe(0);

    const on = search(QUESTION, records, ON);
    expect(on).toHaveLength(5);
    expect(ids(on).at(-1)).toBe("veg");
    expect(on.at(-1)!.reason).toBe("preference-intent");
    expect(memoryPreferenceSlotReserved(on)).toBe(1);
    expect(on.filter((result) => result.signals?.preferenceSlotReserved === 1)).toHaveLength(1);
    expect(JSON.stringify(on.at(-1)!.signals)).not.toContain("vegetarian");
  });

  it("S1b: a user turn stating a preference with no topic overlap is reserved too", () => {
    const hike = turn("hike", "I love hiking with my dog.", "user", "ana", 1);
    const on = search(QUESTION, [...DISTRACTORS, hike], ON);
    expect(ids(on).at(-1)).toBe("hike");
    expect(memoryPreferenceSlotReserved(on)).toBe(1);
  });

  it("S1c: a short list takes the slot by appending, and every ranked result stays", () => {
    const records = [DISTRACTORS[0]!, DISTRACTORS[1]!, VEGETARIAN];
    const base = search(QUESTION, records, { preferenceIntent: false }, 10);
    expect([...ids(base)].sort()).toStrictEqual(["d1", "d2"]);
    const on = search(QUESTION, records, ON, 10);
    expect(ids(on), "short list: the slot is appended and nothing is evicted").toStrictEqual([...ids(base), "veg"]);
    expect(bare(on.slice(0, 2))).toBe(bare(base));
    expect(memoryPreferenceSlotReserved(on)).toBe(1);
  });

  it("S1d: a full list at the caller's limit replaces its last unit with the slot", () => {
    const records = [DISTRACTORS[0]!, DISTRACTORS[1]!, VEGETARIAN];
    const base = search(QUESTION, records, { preferenceIntent: false }, 2);
    expect(base).toHaveLength(2);
    const on = search(QUESTION, records, ON, 2);
    expect(ids(on), "full list: the last unit gives way to the slot").toStrictEqual([base[0]!.record.id, "veg"]);
  });

  it("S1e: a short list of one unit gains the slot; an empty list stays empty", () => {
    const one = search(QUESTION, [DISTRACTORS[0]!, VEGETARIAN], ON, 5);
    expect(ids(one), "one served unit below the limit: appended").toStrictEqual(["d1", "veg"]);
    const full = search(QUESTION, [DISTRACTORS[0]!, VEGETARIAN], ON, 1);
    expect(ids(full), "one served unit at the limit: no slot").toStrictEqual(["d1"]);
    const empty = search(QUESTION, [VEGETARIAN], ON, 5);
    expect(search(QUESTION, [VEGETARIAN], { preferenceIntent: false }, 5)).toStrictEqual([]);
    // The slot joins a list the search served; it does not turn a search that matched nothing into a hit.
    expect(ids(empty), "empty served list: no slot").toStrictEqual([]);
  });

  it("S2: the top result stays first and keeps its place", () => {
    const records = [...DISTRACTORS, VEGETARIAN];
    const base = search(QUESTION, records, { preferenceIntent: false });
    const on = search(QUESTION, records, ON);
    expect(on[0]!.record.id).toBe(base[0]!.record.id);
    expect(ids(on).slice(0, 4)).toStrictEqual(ids(base).slice(0, 4));
    expect(bare([on[0]!])).toBe(bare([base[0]!]));
  });

  it("S3: an overlapping preference already served leaves the list unchanged and the counter at 0", () => {
    const overlap = turn("dine", "I love dinner at a quiet place.", "user", "ana", 2);
    const records = [...DISTRACTORS, overlap, VEGETARIAN];
    const on = search(QUESTION, records, ON);
    expect(ids(on)).toContain("dine");
    expect(ids(on)).not.toContain("veg");
    expect(memoryPreferenceSlotReserved(on)).toBe(0);
    // The slot adds nothing here: the list equals the topic fusion alone.
    const pool = search(QUESTION, records, { preferenceIntent: false }, 50);
    const base = search(QUESTION, records, { preferenceIntent: false });
    const topicOnly = fuseMemoryPreferenceIntent(base, pool.filter((row) => row.record.id !== "veg"), { text: QUESTION, scopes: ["user"], ownerId: "ana" }, 5);
    expect(bare(on)).toBe(bare(topicOnly));
  });

  it("S4: another owner's preference is not reserved for Ana", () => {
    const bo = record("bo-veg", "I'm vegetarian.", { ownerId: "bo", kind: "preference" });
    const boTurn = turn("bo-turn", "I love hiking.", "user", "bo", 3, { ownerId: "bo" });
    const on = search(QUESTION, [...DISTRACTORS, bo, boTurn], ON);
    expect(ids(on)).not.toContain("bo-veg");
    expect(ids(on)).not.toContain("bo-turn");
    expect(memoryPreferenceSlotReserved(on)).toBe(0);
    expect(bare(on)).toBe(bare(search(QUESTION, [...DISTRACTORS, bo, boTurn], { preferenceIntent: false })));
  });

  it("S4b: an admitted same-org preference with no owner is excluded by the owner check itself", () => {
    // A record naming another owner fails admission (owner_mismatch) for Ana's query, so the record the
    // owner check alone has to exclude is an admitted one that is not Ana's: an org record with no owner.
    const org = (row: MemoryRecord): MemoryRecord => ({ ...row, scope: "org", orgId: "o" });
    const { ownerId: _owner, ...unowned } = record("org-veg", "I'm vegetarian.", { kind: "preference" });
    const records = [...DISTRACTORS.map(org), org(unowned as MemoryRecord)];
    const admitted = search("vegetarian", records, { preferenceIntent: false }, 10, "ana", "org");
    expect(ids(admitted), "the unowned org record passes admission for Ana's query").toContain("org-veg");
    const on = search(QUESTION, records, ON, 5, "ana", "org");
    expect(ids(on), "an admitted preference that is not Ana's is not reserved").not.toContain("org-veg");
    expect(memoryPreferenceSlotReserved(on)).toBe(0);
    expect(bare(on)).toBe(bare(search(QUESTION, records, { preferenceIntent: false }, 5, "ana", "org")));
  });

  it("S5: an assistant turn is not reserved", () => {
    const assistant = turn("asst", "I love that idea, I usually pick quiet spots.", "assistant", "guide", 4);
    const on = search(QUESTION, [...DISTRACTORS, assistant], ON);
    expect(ids(on)).not.toContain("asst");
    expect(memoryPreferenceSlotReserved(on)).toBe(0);
  });

  it("S6: a superseded preference is not chosen; the current one is when it states a preference", () => {
    const old = record("old", "I'm vegetarian.", { kind: "preference" });
    const plain = record("new-plain", "I eat meat again now.", { kind: "episodic", metadata: { supersedes: ["old"] } });
    const none = search(QUESTION, [...DISTRACTORS, old, plain], ON);
    expect(ids(none)).not.toContain("old");
    expect(memoryPreferenceSlotReserved(none)).toBe(0);

    const old2 = record("old2", "I'm vegetarian.", { kind: "preference" });
    const current = record("new-pref", "I prefer steak these days.", { kind: "preference", metadata: { supersedes: ["old2"] } });
    const some = search(QUESTION, [...DISTRACTORS, old2, current], ON);
    expect(ids(some)).not.toContain("old2");
    expect(ids(some).at(-1)).toBe("new-pref");
    expect(memoryPreferenceSlotReserved(some)).toBe(1);
  });

  it("S7: no cue, an exact lookup or no ownerId leaves the list byte-equal", () => {
    const records = [...DISTRACTORS, VEGETARIAN];
    const plain = "Is the place for dinner tonight open?";
    expect(JSON.stringify(search(plain, records, ON))).toBe(JSON.stringify(search(plain, records, undefined)));
    const exact: MemoryRetrievalPolicy = { mode: "exact" };
    expect(JSON.stringify(search(QUESTION, records, { ...exact, preferenceIntent: true })))
      .toBe(JSON.stringify(search(QUESTION, records, exact)));
    // Without an owner the shared records are the whole world and none of them is the asker's own preference.
    const shared = [...DISTRACTORS, record("team", "The team prefers quiet places.", { kind: "preference" })]
      .map((row) => ({ ...row, ownerId: undefined, scope: "workspace", workspaceId: "w" }) as MemoryRecord);
    expect(JSON.stringify(search(QUESTION, shared, ON, 5, null, "workspace"))).toBe(JSON.stringify(search(QUESTION, shared, undefined, 5, null, "workspace")));
    for (const results of [search(plain, records, ON), search(QUESTION, records, { ...exact, preferenceIntent: true }), search(QUESTION, shared, ON, 5, null, "workspace")]) {
      expect(memoryPreferenceSlotReserved(results)).toBe(0);
    }
  });

  it("S8: the replacement drops a whole dialogue group, not a part of one", () => {
    const row = (id: string, group?: readonly string[]): MemorySearchResult => ({
      record: record(id, `row ${id}`), score: 1, reason: "base",
      ...(group === undefined ? {} : { dialogueGroup: { anchorId: group[0]!, recordIds: group } })
    });
    const served = [row("a"), row("b"), row("c"), row("g1", ["g1", "g2"]), row("g2", ["g1", "g2"])];
    const pool = [...served, { record: VEGETARIAN, score: 1, reason: "base" }];
    const query: MemoryQuery = { text: QUESTION, scopes: ["user"], ownerId: "ana" };
    const fused = fuseMemoryPreferenceIntent(served, pool, query, 5);
    expect(fused.map((result) => result.record.id)).toStrictEqual(["a", "b", "c", "veg"]);
    // A top group that fills the list stays.
    const whole = [row("g1", ["g1", "g2"]), row("g2", ["g1", "g2"])];
    const kept = fuseMemoryPreferenceIntent(whole, [...whole, { record: VEGETARIAN, score: 1, reason: "base" }], query, 2);
    expect(kept.map((result) => result.record.id)).toStrictEqual(["g1", "g2"]);
  });
  it("S9: zero-score slot candidates are taken newest first", () => {
    const older = record("older", "I'm vegetarian.", { kind: "preference", createdAt: "2026-01-05T00:00:00.000Z", updatedAt: "2026-01-05T00:00:00.000Z" });
    const newer = record("newer", "I'm pescatarian.", { kind: "preference", createdAt: "2026-02-10T00:00:00.000Z", updatedAt: "2026-02-10T00:00:00.000Z" });
    const on = search(QUESTION, [...DISTRACTORS, older, newer], ON);
    expect(ids(on).at(-1), "the newest admitted preference takes the slot").toBe("newer");
    expect(ids(on)).not.toContain("older");
  });

  it("S10: a preference closed by a correction is not chosen; the current one is", () => {
    // The closing write is the newer one, so newest-first order alone would pick tea.
    const tea = { ...statedPreference("tea", "I prefer tea.", "tea", "2026-01-05T00:00:00.000Z", { validTo: "2026-02-10T00:00:00.000Z", supersededBy: "coffee" }),
      updatedAt: "2026-02-20T00:00:00.000Z" };
    const coffee = statedPreference("coffee", "I prefer coffee these days.", "coffee", "2026-02-10T00:00:00.000Z");
    const both = search(QUESTION, [...DISTRACTORS, tea, coffee], ON);
    expect(ids(both).at(-1), "the current preference takes the slot").toBe("coffee");
    expect(ids(both)).not.toContain("tea");
    expect(memoryPreferenceSlotReserved(both)).toBe(1);
  });

  it("S11: a closed preference alone gets no slot", () => {
    const tea = statedPreference("tea", "I prefer tea.", "tea", "2026-01-05T00:00:00.000Z", { validTo: "2026-02-10T00:00:00.000Z", supersededBy: "coffee" });
    const closedOnly = search(QUESTION, [...DISTRACTORS, tea], ON);
    expect(ids(closedOnly), "a closed preference alone gets no slot").not.toContain("tea");
    expect(memoryPreferenceSlotReserved(closedOnly)).toBe(0);
    expect(bare(closedOnly)).toBe(bare(search(QUESTION, [...DISTRACTORS, tea], { preferenceIntent: false })));
  });
  it("S12: under answer-time selection the slot reads the caller's limit, not the widened selection depth", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (const row of [DISTRACTORS[0]!, DISTRACTORS[1]!, VEGETARIAN]) await store.put(row);
    const query: MemoryQuery = { text: QUESTION, scopes: ["user"], ownerId: "ana", limit: 2, now: NOW };
    const failing = { selector: { select: async (): Promise<string> => { throw new Error("selector down"); } } };
    const selected = await store.search({ ...query, retrieval: { preferenceIntent: true, answerTimeSelection: true } }, failing);
    const plain = await store.search({ ...query, retrieval: ON });
    const contents = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.content);
    expect(contents(plain)).toHaveLength(2);
    expect(contents(plain).at(-1)).toBe("I'm vegetarian.");
    expect(contents(selected), "a full caller window keeps the slot through the selection fallback").toStrictEqual(contents(plain));
  });

  it("S13: a closed preference served by the topic fusion does not take the place of the current one", () => {
    const tea = statedPreference("tea", "I prefer tea at dinner tonight.", "tea", "2026-01-05T00:00:00.000Z", { validTo: "2026-02-10T00:00:00.000Z", supersededBy: "coffee" });
    const coffee = statedPreference("coffee", "I prefer coffee these days.", "coffee", "2026-02-10T00:00:00.000Z");
    const on = search(QUESTION, [...DISTRACTORS, tea, coffee], ON);
    expect(ids(on).at(-1), "the current preference takes the slot").toBe("coffee");
    expect(memoryPreferenceSlotReserved(on)).toBe(1);
    expect(on[0]!.record.id).toBe(search(QUESTION, [...DISTRACTORS, tea, coffee], { preferenceIntent: false })[0]!.record.id);
  });
  it("S14: on a widened answer-time selection pass the slot sits inside the caller's window, so a failed selector serves it", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (const row of [...DISTRACTORS, VEGETARIAN]) await store.put(row);
    const query: MemoryQuery = { text: QUESTION, scopes: ["user"], ownerId: "ana", limit: 2, now: NOW };
    const failing = { selector: { select: async (): Promise<string> => { throw new Error("selector down"); } } };
    const selected = await store.search({ ...query, retrieval: { preferenceIntent: true, answerTimeSelection: true } }, failing);
    const plain = await store.search({ ...query, retrieval: ON });
    const contents = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.content);
    expect(contents(plain).at(-1), "the plain search serves the slot last").toBe("I'm vegetarian.");
    expect(contents(selected), "eight scored rows above the caller's limit: the slot is inside the caller's window").toContain("I'm vegetarian.");
    expect(contents(selected)[0], "the top result stays first").toBe(contents(plain)[0]);
    expect(contents(selected)).toStrictEqual(contents(plain));
  });

  it("S15: a widened served list places the slot at the caller window's last position and keeps the rows below it", () => {
    const row = (id: string, group?: readonly string[]): MemorySearchResult => ({
      record: record(id, `row ${id}`), score: 1, reason: "base",
      ...(group === undefined ? {} : { dialogueGroup: { anchorId: group[0]!, recordIds: group } })
    });
    const query: MemoryQuery = { text: QUESTION, scopes: ["user"], ownerId: "ana", limit: 100 };
    const pref = { record: VEGETARIAN, score: 0, reason: "base" };
    const served = ["a", "b", "c", "d", "e", "f"].map((id) => row(id));
    const fused = fuseMemoryPreferenceIntent(served, served, query, served.length, [pref], 3);
    expect(fused.map((result) => result.record.id), "full caller window: the slot takes position 2, the displaced row follows it")
      .toStrictEqual(["a", "b", "veg", "c", "d", "e", "f"]);
    // A group that straddles the caller's limit leaves a short window, and the slot is appended inside it.
    const grouped = [row("a"), row("g1", ["g1", "g2"]), row("g2", ["g1", "g2"]), row("b")];
    const short = fuseMemoryPreferenceIntent(grouped, grouped, query, grouped.length, [pref], 2);
    expect(short.map((result) => result.record.id), "short caller window: the slot is appended inside it").toStrictEqual(["a", "veg", "g1", "g2", "b"]);
    // A widened list at the pass's own depth gives up its last unit to stay within that depth.
    const atDepth = fuseMemoryPreferenceIntent(served, served, { ...query, limit: 6 }, served.length, [pref], 3);
    expect(atDepth.map((result) => result.record.id), "a list at the pass depth keeps its length").toStrictEqual(["a", "b", "veg", "c", "d", "e"]);
  });
  it("S16: the store's validity reorder keeps the top result first and the reserved slot last", async () => {
    const drink = "Can you suggest a drink for dinner tonight?";
    const tea = statedPreference("tea", "I prefer tea as my drink at dinner tonight.", "tea", "2026-01-05T00:00:00.000Z", { validTo: "2026-02-10T00:00:00.000Z", supersededBy: "coffee" });
    const coffee = statedPreference("coffee", "I prefer coffee these days.", "coffee", "2026-02-10T00:00:00.000Z");
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (const row of [tea, coffee, DISTRACTORS[0]!]) await store.put(row);
    const query: MemoryQuery = { text: drink, scopes: ["user"], ownerId: "ana", limit: 5, now: NOW };
    const base = await store.search({ ...query, retrieval: { preferenceIntent: false, conversationFactValidity: "current" } });
    const on = await store.search({ ...query, retrieval: { preferenceIntent: true, conversationFactValidity: "current" } });
    const contents = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.content);
    expect(contents(base)[0], "the closed preference ranks first on its topic words").toBe(tea.content);
    expect(memoryPreferenceSlotReserved(on)).toBe(1);
    expect(contents(on), "the top result stays first and the slot stays last through the reorder").toStrictEqual([...contents(base), coffee.content]);
  });
  it("S16b: the supersession-family order keeps the reserved slot last too", async () => {
    const drink = "Can you suggest a drink for dinner tonight?";
    const tea = statedPreference("tea", "I prefer tea as my drink at dinner tonight.", "tea", "2026-01-05T00:00:00.000Z", { validTo: "2026-02-10T00:00:00.000Z", supersededBy: "coffee" });
    const coffee = statedPreference("coffee", "I prefer coffee these days.", "coffee", "2026-02-10T00:00:00.000Z");
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (const row of [tea, coffee, DISTRACTORS[0]!]) await store.put(row);
    const query: MemoryQuery = { text: drink, scopes: ["user"], ownerId: "ana", limit: 5, now: NOW };
    const retrieval: MemoryRetrievalPolicy = { conversationFactValidity: "auto", supersessionOrder: true };
    const base = await store.search({ ...query, retrieval: { ...retrieval, preferenceIntent: false } });
    const on = await store.search({ ...query, retrieval: { ...retrieval, preferenceIntent: true } });
    const contents = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.content);
    expect(contents(base)[0]).toBe(tea.content);
    expect(contents(on), "the newer slot row does not move above the rows the search ranked").toStrictEqual([...contents(base), coffee.content]);
  });
  it("S17: same-day zero-score preferences are taken newest first by the full timestamp", () => {
    // The shared tag puts the 09:00 record first in content-hash order, so a day-floored order picks it.
    const morning = record("morning", "I'm vegetarian.", { kind: "preference", tags: ["diet"], createdAt: "2026-02-10T09:00:00.000Z", updatedAt: "2026-02-10T09:00:00.000Z" });
    const evening = record("evening", "I eat fish now, so pescatarian.", { kind: "preference", tags: ["diet"], createdAt: "2026-02-10T17:00:00.000Z", updatedAt: "2026-02-10T17:00:00.000Z" });
    for (const records of [[...DISTRACTORS, morning, evening], [...DISTRACTORS, evening, morning]]) {
      const on = search(QUESTION, records, ON);
      expect(ids(on).at(-1), "the 17:00 restatement takes the slot").toBe("evening");
      expect(ids(on)).not.toContain("morning");
    }
    // Equal updatedAt: createdAt decides.
    const a = record("a-pref", "I'm vegetarian.", { kind: "preference", createdAt: "2026-02-10T09:00:00.000Z", updatedAt: "2026-02-10T18:00:00.000Z" });
    const b = record("b-pref", "I eat fish now, so pescatarian.", { kind: "preference", createdAt: "2026-02-10T08:00:00.000Z", updatedAt: "2026-02-10T18:00:00.000Z" });
    expect(ids(search(QUESTION, [...DISTRACTORS, b, a], ON)).at(-1), "equal updatedAt: the later createdAt takes the slot").toBe("a-pref");
  });
  it("S14b: on a widened pass a preference served below the caller's window does not stand in for the slot", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    const atDinner = record("veg-dinner", "I'm vegetarian at dinner.", { kind: "preference" });
    for (const row of [...DISTRACTORS, atDinner]) await store.put(row);
    const query: MemoryQuery = { text: QUESTION, scopes: ["user"], ownerId: "ana", limit: 2, now: NOW };
    const failing = { selector: { select: async (): Promise<string> => { throw new Error("selector down"); } } };
    const selected = await store.search({ ...query, retrieval: { preferenceIntent: true, answerTimeSelection: true } }, failing);
    const plain = await store.search({ ...query, retrieval: ON });
    const contents = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.content);
    expect(contents(plain)).toContain(atDinner.content);
    expect(contents(selected), "the preference below the caller's window moves inside it").toContain(atDinner.content);
    expect(contents(selected)[0]).toBe(contents(plain)[0]);

    const row = (id: string): MemorySearchResult => ({ record: record(id, `row ${id}`), score: 1, reason: "base" });
    const served = [row("a"), row("b"), row("c"), row("d"), { record: VEGETARIAN, score: 1, reason: "base" }];
    const fused = fuseMemoryPreferenceIntent(served, served, { text: "zzz qqq", scopes: ["user"], ownerId: "ana", limit: 100 }, served.length, [], 2);
    expect(fused.map((result) => result.record.id), "the served preference takes the slot inside the window and leaves its old place")
      .toStrictEqual(["a", "veg", "b", "c", "d"]);
    expect(memoryPreferenceSlotReserved(fused.slice(0, 2))).toBe(1);
  });

  it("S14c: aggregate expansion keeps the reserved slot at the last position of the caller's limit", () => {
    const text = "How many different places for dinner would you suggest?";
    const aggregate: MemoryRetrievalPolicy = { preferenceIntent: true, aggregateExpansion: true };
    const counting = (id: string) => record(id, `how many different different places dinner many ${id}`);
    const plainRow = (id: string) => record(id, `places dinner suggest would ${id}`);
    const small = [counting("a0"), counting("a1"), ...["b0", "b1", "b2", "b3"].map(plainRow), VEGETARIAN];
    const large = [...["a0", "a1", "a2", "a3", "a4", "a5"].map(counting), ...["b0", "b1", "b2", "b3", "b4", "b5"].map(plainRow), VEGETARIAN];
    for (const records of [small, large]) {
      const fused = search(text, records, aggregate);
      expect(fused).toHaveLength(5);
      expect(ids(fused).at(-1), "the fused list serves the slot last").toBe("veg");
      expect(memoryPreferenceSlotReserved(fused)).toBe(1);
      expect(fused.filter((result) => result.record.id === "veg")).toHaveLength(1);
    }
  });

  it("S14d: a recall counting question gets no slot when its cue appears only once aggregate expansion strips the counting frame", () => {
    const counting = (id: string) => record(id, `how many different different places dinner many ${id}`);
    const plainRow = (id: string) => record(id, `places dinner suggest would ${id}`);
    const small = [counting("a0"), counting("a1"), ...["b0", "b1", "b2", "b3"].map(plainRow), VEGETARIAN];
    for (const text of ["How many times did you suggest a dinner place?", "How many different places for dinner did you suggest?"]) {
      const without = search(text, small, { aggregateExpansion: true });
      const on = search(text, small, { preferenceIntent: true, aggregateExpansion: true });
      expect(ids(on), `${text}: the counted items stay served`).not.toContain("veg");
      expect(memoryPreferenceSlotReserved(on), `${text}: no reserved slot`).toBe(0);
      expect(bare(on), `${text}: the list equals the list without preferenceIntent`).toBe(bare(without));
    }
    // Control: a recommendation question with aggregate expansion on keeps the slot inside the caller's window.
    const cued = search("How many different places for dinner would you suggest?", small, { preferenceIntent: true, aggregateExpansion: true });
    expect(cued).toHaveLength(5);
    expect(ids(cued).at(-1), "a cued question serves the slot last").toBe("veg");
    expect(memoryPreferenceSlotReserved(cued)).toBe(1);
  });
});
