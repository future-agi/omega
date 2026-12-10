import { describe, expect, it, vi } from "vitest";
import { explainMemoryRecall } from "../memory-explain.js";
import { InMemoryMemoryStore, searchMemoryRecords } from "../stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";

// Synthetic contract fixtures only; these are not benchmark questions or accuracy evidence.
const NOW = "2026-03-01T12:00:00.000Z";
const RECOMMEND = "Can you recommend some trails near the coast for hiking?";

type Role = "user" | "assistant";

function record(id: string, content: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id, scope: "user", ownerId: "dana", kind: "episodic", content, tags: [], importance: 0.5,
    createdAt: NOW, updatedAt: NOW, ...extra
  };
}

/** A raw conversation turn exactly as the runtime and the ingest pipeline write one. */
function turn(id: string, content: string, role: Role, speaker: string, index: number, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return record(id, content, {
    metadata: { source: {
      version: "conversation-raw/v1", conversationId: "chat-1", sessionId: "chat-1", turnIndex: index,
      turnId: `t${index}`, speaker, role, coordinateSystem: "stored-record",
      originalSpan: { start: 0, end: content.length },
      participants: [{ id: "dana", name: "Dana" }, { id: "guide", name: "Guide" }, { id: "sam", name: "Sam" }]
    } },
    ...extra
  });
}

// Base ranking: every distractor shares several question words, so a limit of 4 is filled with them.
const DISTRACTORS = [
  record("d1", "The trails near the coast flooded for some weeks."),
  record("d2", "Some trails near the coast are closed for repairs."),
  record("d3", "Can the coast road near the pier stay open for you?"),
  record("d4", "Some of the coast near the harbour is private land."),
  record("d5", "The trails near the old mill are muddy."),
  record("d6", "You can see the coast from the ridge.")
];
// The user's earlier stated preference: it shares only the topic noun "hiking" with the question.
const PREFERENCE_TURN = turn("pref-turn", "I love hiking with my dog, ideally somewhere shady.", "user", "dana", 1);
const PREFERENCE_RECORD = record("pref-record", "Dana prefers quiet hiking routes without crowds.", { kind: "preference" });

function search(text: string, records: MemoryRecord[], retrieval: MemoryRetrievalPolicy | undefined, limit = 4) {
  const query: MemoryQuery = {
    text, scopes: ["user"], ownerId: "dana", limit, now: NOW,
    ...(retrieval === undefined ? {} : { retrieval })
  };
  return searchMemoryRecords(records, query);
}

const ids = (results: ReturnType<typeof search>) => results.map((result) => result.record.id);
const ON = { preferenceIntent: true } as const;

describe("preference-intent recall (opt-in)", () => {
  it("a recommendation question serves the user's earlier stated preference that base ranking leaves out", () => {
    const records = [...DISTRACTORS, PREFERENCE_TURN];
    const off = search(RECOMMEND, records, undefined);
    expect(off).toHaveLength(4);
    expect(ids(off)).not.toContain("pref-turn");

    const on = search(RECOMMEND, records, ON);
    expect(on).toHaveLength(4);
    expect(ids(on)).toContain("pref-turn");
    const added = on.find((result) => result.record.id === "pref-turn")!;
    expect(added.reason).toBe("preference-intent");
    expect(added.strategy?.matched).toContain("preference-intent:recommend");
    // A preference-kind record of the same user is preference evidence too.
    expect(ids(search(RECOMMEND, [...DISTRACTORS, PREFERENCE_RECORD], ON))).toContain("pref-record");
  });

  it("assistant turns and other users' preferences are never added", () => {
    const records = [
      ...DISTRACTORS,
      PREFERENCE_TURN,
      turn("assistant-turn", "I love hiking too, I usually pick shady trails.", "assistant", "guide", 2),
      // Another participant's turn in a shared conversation, and another user's own records.
      turn("other-speaker", "I love hiking at dawn.", "user", "sam", 3),
      turn("other-owner", "I always go hiking on Sundays.", "user", "sam", 4, { ownerId: "sam", scope: "org", orgId: "acme" }),
      record("other-pref", "Sam prefers hiking in the desert.", { kind: "preference", ownerId: "sam", scope: "org", orgId: "acme" })
    ];
    const query = (retrieval?: MemoryRetrievalPolicy): MemoryQuery => ({
      text: RECOMMEND, scopes: ["user", "org"], ownerId: "dana", orgId: "acme", limit: 4, now: NOW,
      ...(retrieval === undefined ? {} : { retrieval })
    });
    const off = searchMemoryRecords(records, query());
    const on = searchMemoryRecords(records, query(ON));
    for (const id of ["assistant-turn", "other-speaker", "other-owner", "other-pref"]) {
      expect(ids(off)).not.toContain(id);
      expect(ids(on)).not.toContain(id);
    }
    // Only the user's own stated preference is added.
    expect(on.filter((result) => result.reason === "preference-intent").map((result) => result.record.id)).toStrictEqual(["pref-turn"]);
  });

  it("non-recommendation questions are byte-identical with the flag on", () => {
    const records = [...DISTRACTORS, PREFERENCE_TURN, PREFERENCE_RECORD];
    for (const text of [
      "Which trails near the coast are closed?",
      "When did the trails near the coast flood?",
      "Is the coast road near the pier open?"
    ]) {
      expect(JSON.stringify(search(text, records, ON))).toBe(JSON.stringify(search(text, records, undefined)));
      expect(JSON.stringify(search(text, records, { ...ON, mode: "hybrid" })))
        .toBe(JSON.stringify(search(text, records, { mode: "hybrid" })));
    }
    // Control: the same records and flag do change a recommendation question.
    expect(ids(search(RECOMMEND, records, ON))).toContain("pref-turn");
    // An exact lookup never takes the preference leg, even for a recommendation question.
    expect(JSON.stringify(search(RECOMMEND, records, { ...ON, mode: "exact" })))
      .toBe(JSON.stringify(search(RECOMMEND, records, { mode: "exact" })));
  });

  it("preferenceIntent OFF, false, a string, inherited or a throwing accessor is byte-identical to omitted", () => {
    const records = [...DISTRACTORS, PREFERENCE_TURN, PREFERENCE_RECORD];
    const omitted = JSON.stringify(search(RECOMMEND, records, undefined));
    const empty = JSON.stringify(search(RECOMMEND, records, {}));
    expect(empty).toBe(omitted);
    const get = vi.fn(() => { throw new Error("preferenceIntent getter ran"); });
    const variants: MemoryRetrievalPolicy[] = [
      { preferenceIntent: false },
      { preferenceIntent: "true" } as unknown as MemoryRetrievalPolicy,
      Object.create({ preferenceIntent: true }) as MemoryRetrievalPolicy,
      Object.defineProperty({}, "preferenceIntent", { get, enumerable: true }) as MemoryRetrievalPolicy,
      Object.defineProperty({}, "preferenceIntent", { get: () => true, enumerable: false }) as MemoryRetrievalPolicy
    ];
    for (const retrieval of variants) expect(JSON.stringify(search(RECOMMEND, records, retrieval))).toBe(omitted);
    expect(get).not.toHaveBeenCalled();
    // The flag really changes this question when it is own data true, so equality above is not vacuous.
    expect(JSON.stringify(search(RECOMMEND, records, ON))).not.toBe(omitted);
  });

  it("the top base results keep their order and the limit is respected", () => {
    const extra = [
      turn("pref-2", "My favorite hiking snack is dried mango.", "user", "dana", 5),
      turn("pref-3", "I usually go hiking before work.", "user", "dana", 6),
      turn("pref-4", "I'm into hiking with friends lately.", "user", "dana", 7)
    ];
    const records = [...DISTRACTORS, PREFERENCE_TURN, PREFERENCE_RECORD, ...extra];
    for (const limit of [1, 2, 3, 4, 5, 6]) {
      const off = search(RECOMMEND, records, undefined, limit);
      const on = search(RECOMMEND, records, ON, limit);
      const head = Math.ceil(limit / 2);
      expect(on.length).toBeLessThanOrEqual(limit);
      expect(on).toHaveLength(off.length);
      expect(ids(on).slice(0, head)).toStrictEqual(ids(off).slice(0, head));
      const added = on.filter((result) => result.reason === "preference-intent");
      expect(added.length).toBeLessThanOrEqual(Math.ceil(limit / 3));
      expect(new Set(ids(on)).size).toBe(on.length);
      // The base results that remain keep their relative order.
      const kept = ids(on).filter((id) => ids(off).includes(id));
      expect(kept).toStrictEqual(ids(off).filter((id) => kept.includes(id)));
      if (limit >= 3) expect(added.length).toBeGreaterThan(0);
    }
  });

  it("an exact lookup is byte-identical with the flag on, explanation included", () => {
    const records = [record("exact", "recommend trails coast hiking"), PREFERENCE_TURN, PREFERENCE_RECORD];
    const text = "recommend trails coast hiking";
    const off = search(text, records, { mode: "exact" });
    expect(off.length).toBeGreaterThan(0);
    expect(JSON.stringify(search(text, records, { ...ON, mode: "exact" }))).toBe(JSON.stringify(off));
    // Control: outside exact mode the same flag serves the preference.
    expect(ids(search(RECOMMEND, [...DISTRACTORS, PREFERENCE_TURN], ON))).toContain("pref-turn");
  });

  it("the explanation names the cue apart from the cues that chose the law", () => {
    const [first] = search(RECOMMEND, [...DISTRACTORS, PREFERENCE_TURN], ON);
    expect(first!.strategy!.matched).toContain("preference-intent:recommend");
    expect(first!.strategy!.why).not.toContain("selected from preference-intent");
    expect(first!.strategy!.why).toContain("preference intent from preference-intent:recommend");
  });

  it("added records pass minScore and keep their own scores", () => {
    const records = [...DISTRACTORS, PREFERENCE_TURN];
    const pool = search(RECOMMEND, records, undefined, 50);
    const own = pool.find((result) => result.record.id === "pref-turn")!;
    const on = search(RECOMMEND, records, ON);
    expect(on.find((result) => result.record.id === "pref-turn")!.score).toBe(own.score);
    // Above the preference turn's own score, minScore withholds it from the leg as from the base list.
    const minScore = own.score + 0.5;
    const gated = search(RECOMMEND, records, { ...ON, minScore });
    expect(ids(gated)).not.toContain("pref-turn");
    // Only the explanation's cue stamp differs from the same query without the flag.
    const unstamped = (results: MemorySearchResult[]) => results.map(({ strategy: _strategy, ...rest }) => rest);
    expect(JSON.stringify(unstamped(gated))).toBe(JSON.stringify(unstamped(search(RECOMMEND, records, { minScore }))));
  });

  it("without an own-data string ownerId the flag does nothing: byte-identical to OFF, explanation included", () => {
    const unowned = (id: string, content: string, speaker: string, index: number) => {
      const { ownerId: _owner, ...rest } = turn(id, content, "user", speaker, index, { scope: "workspace", workspaceId: "w" });
      return rest as MemoryRecord;
    };
    const distractors = DISTRACTORS.map(({ ownerId: _owner, ...rest }) => ({ ...rest, scope: "workspace", workspaceId: "w" }) as MemoryRecord);
    const records = [
      ...distractors,
      unowned("caroline", "I love hiking in the rain.", "caroline", 1),
      unowned("user", "I usually go hiking at sunrise.", "user", 2),
      // A team-level preference record in the shared scope is not the asker's own preference either.
      { ...record("team", "The team prefers hiking routes with a cafe.", { kind: "preference", scope: "workspace", workspaceId: "w" }), ownerId: undefined } as MemoryRecord
    ];
    const query = (retrieval?: MemoryRetrievalPolicy): MemoryQuery => ({
      text: RECOMMEND, scopes: ["workspace"], workspaceId: "w", limit: 4, now: NOW, ...(retrieval === undefined ? {} : { retrieval })
    });
    const off = JSON.stringify(searchMemoryRecords(records, query()));
    expect(JSON.stringify(searchMemoryRecords(records, query(ON)))).toBe(off);
    // An ownerId that is not own string data counts as absent too.
    const inherited = Object.assign(Object.create({ ownerId: "dana" }), query(ON)) as MemoryQuery;
    expect(JSON.stringify(searchMemoryRecords(records, inherited))).toBe(JSON.stringify(searchMemoryRecords(records, Object.assign(Object.create({ ownerId: "dana" }), query()) as MemoryQuery)));
    // Control: the same unowned turn is preference evidence once the query names its owner.
    const owned = records.map((row) => row.id === "user" ? { ...row, ownerId: "dana", scope: "user", workspaceId: undefined, metadata: { source: { ...(row.metadata!.source as object), speaker: "dana" } } } as MemoryRecord : row);
    const ownedQuery: MemoryQuery = { ...query(ON), scopes: ["user", "workspace"], ownerId: "dana" };
    expect(searchMemoryRecords(owned, ownedQuery).filter((result) => result.reason === "preference-intent").map((result) => result.record.id)).toStrictEqual(["user"]);
  });

  it("recalling the assistant's recommendation, suggestions, advice, tips or ideas is byte-identical with the flag on", async () => {
    const { memoryPreferenceIntentCue } = await import("./preference-intent.js");
    const records = [...DISTRACTORS, PREFERENCE_TURN, PREFERENCE_RECORD];
    for (const text of [
      "What was your recommendation for hiking trails near the coast?",
      "Can you list your suggestions for hiking trails near the coast?",
      "What was your advice about hiking trails near the coast?",
      "Can you repeat your tips for hiking near the coast?",
      "What were your ideas for hiking trails near the coast?"
    ]) {
      expect(memoryPreferenceIntentCue(text)).toBeUndefined();
      expect(JSON.stringify(search(text, records, ON))).toBe(JSON.stringify(search(text, records, undefined)));
    }
    // Control: the same cue words in a request for a new recommendation do take the leg.
    expect(memoryPreferenceIntentCue("Do you have any suggestions for hiking trails near the coast?")).toBe("suggest");
  });

  it("a question recalling what someone else recommended, suggested or advised is byte-identical with the flag on", async () => {
    const { memoryPreferenceIntentCue } = await import("./preference-intent.js");
    const records = [...DISTRACTORS, PREFERENCE_TURN, PREFERENCE_RECORD];
    for (const text of [
      "Which hiking trails near the coast did Sam recommend?",
      "What hiking trails near the coast did my friend suggest?",
      "What did my doctor advise about hiking near the coast?"
    ]) {
      expect(memoryPreferenceIntentCue(text)).toBeUndefined();
      expect(JSON.stringify(search(text, records, ON))).toBe(JSON.stringify(search(text, records, undefined)));
    }
    expect(memoryPreferenceIntentCue("Which hiking trails near the coast would you recommend?")).toBe("recommend");
  });

  it("the plan names the cue only when the store takes the leg: one exact-mode predicate on the effective policy", async () => {
    const { resolveMemoryRetrievalPlan } = await import("../stores/memory.js");
    const matched = (retrieval: MemoryRetrievalPolicy) =>
      resolveMemoryRetrievalPlan({ text: RECOMMEND, scopes: ["user"], ownerId: "dana", retrieval })?.classification.matched ?? [];
    // An own enumerable accessor mode: the strategy layer copies its value, so the effective policy is exact
    // and the store skips the leg; the explanation must not claim it.
    const exactAccessor = Object.defineProperty({ ...ON }, "mode", { get: () => "exact", enumerable: true }) as MemoryRetrievalPolicy;
    expect(matched(exactAccessor)).not.toContain("preference-intent:recommend");
    // Control: own data hybrid, or no mode, keeps the stamp.
    expect(matched({ ...ON, mode: "hybrid" })).toContain("preference-intent:recommend");
    expect(matched(ON)).toContain("preference-intent:recommend");
  });

  it("fuses to the length the base pass served under a widened answer budget", async () => {
    const { resolveMemoryRetrievalPlan } = await import("../stores/memory.js");
    const { fuseMemoryPreferenceIntent } = await import("./preference-intent.js");
    const text = "List all the hiking trails near the coast you would recommend.";
    const retrieval = { ...ON, answerFromRecalledEvidence: true } as const;
    const budget = resolveMemoryRetrievalPlan({ text, scopes: ["user"], ownerId: "dana", retrieval })?.answerBudget;
    expect(budget).toBeGreaterThan(4);
    const wide = Array.from({ length: budget! + 6 }, (_, index) => record(`w${index}`, `Some trails near the coast, stretch ${index}.`));
    const records = [...wide, PREFERENCE_TURN, PREFERENCE_RECORD];
    const off = search(text, records, { answerFromRecalledEvidence: true }, budget);
    const on = search(text, records, retrieval, budget);
    expect(off).toHaveLength(budget!);
    expect(on).toHaveLength(off.length);
    expect(ids(on).slice(0, Math.ceil(budget! / 2))).toStrictEqual(ids(off).slice(0, Math.ceil(budget! / 2)));
    expect(on.some((result) => result.reason === "preference-intent")).toBe(true);
    // The fused list never outgrows what the base pass served, whatever limit the caller passed.
    const served = off.slice(0, 3);
    const pool = [...off, ...search(text, records, undefined, records.length).filter((row) => !ids(off).includes(row.record.id))];
    const query: MemoryQuery = { text, scopes: ["user"], ownerId: "dana", limit: budget, retrieval };
    expect(fuseMemoryPreferenceIntent(served, pool, query, served.length).length).toBeLessThanOrEqual(served.length);
  });

  it("a question that recalls advice already given is byte-identical with the flag on", () => {
    const records = [...DISTRACTORS, PREFERENCE_TURN, PREFERENCE_RECORD];
    for (const text of [
      "What trails near the coast did you recommend for hiking?",
      "Can you remind me which coast trails you suggested for hiking?",
      "Which hiking trails near the coast were recommended last time?"
    ]) expect(JSON.stringify(search(text, records, ON))).toBe(JSON.stringify(search(text, records, undefined)));
    // Control: a request for a new recommendation does take the leg.
    expect(ids(search(RECOMMEND, records, ON))).toContain("pref-turn");
  });

  it("never splits a dialogue group across the kept head", async () => {
    const { fuseMemoryPreferenceIntent } = await import("./preference-intent.js");
    const row = (id: string, score: number, group?: readonly string[]): MemorySearchResult => ({
      record: record(id, `row ${id}`), score, reason: "base",
      ...(group === undefined ? {} : { dialogueGroup: { anchorId: group[0]!, recordIds: group } })
    });
    const served = [row("a", 9), row("g1", 8, ["g1", "g2"]), row("g2", 7, ["g1", "g2"]), row("b", 6)];
    const pool = [...served, { record: PREFERENCE_TURN, score: 1, reason: "base" }, { record: PREFERENCE_RECORD, score: 1, reason: "base" }];
    const query: MemoryQuery = { text: RECOMMEND, scopes: ["user"], ownerId: "dana", limit: 4 };
    const fused = fuseMemoryPreferenceIntent(served, pool, query, 4).map((result) => result.record.id);
    expect(fused.slice(0, 3)).toStrictEqual(["a", "g1", "g2"]);
    expect(fused).toHaveLength(4);
    expect(fused[3]).toBe("pref-turn");
  });

  it("explaining a recall never invokes a preferenceIntent accessor", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "user", ownerId: "dana", tags: [], importance: 0.5, content: "I love hiking with my dog." });
    const get = vi.fn(() => { throw new Error("preferenceIntent getter ran"); });
    const retrieval = Object.defineProperty({}, "preferenceIntent", { get, enumerable: true }) as MemoryRetrievalPolicy;
    await explainMemoryRecall(store, { text: RECOMMEND, scopes: ["user"], ownerId: "dana", retrieval });
    expect(get).not.toHaveBeenCalled();
  });
});
