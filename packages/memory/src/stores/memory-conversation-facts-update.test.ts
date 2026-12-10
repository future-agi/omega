import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, applyConversationFactValidityPreference, buildContextPack, renderContextPack } from "./memory.js";
import type { MemorySelectionRequest } from "../memory-selection.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";

const t1 = "2023-06-01T10:00:00.000Z", t2 = "2023-06-02T10:00:00.000Z";
function fact(id: string, closed = false, correction = false): MemoryRecord {
  const object = closed ? "Elmport" : "Pinehaven", subjectId = '["conversation-a","participant","bea"]';
  return { id, scope: "user", ownerId: "owner", agentId: "agent", kind: "semantic", content: `Bea lives in ${object}.`, tags: [], importance: closed ? 0.9 : 0.1,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", metadata: {
      source: { conversationId: "conversation-a", sessionId: "source", turnIndex: closed ? 1 : 2, turnId: closed ? "old" : "new", speaker: "bea", timestamp: closed ? t1 : t2 },
      fact: { version: "conversation-fact/v1", subjectId, subject: "Bea", relation: "state:residence.city", object, event: false, negated: false, assertionStatus: "asserted",
        canonicalKey: JSON.stringify(["conversation-fact/v1", subjectId, "state:residence.city", object.toLowerCase(), null, "asserted", false, "semantic"]),
        sourceRecordIds: [], sourceTurnIds: [], sourceSpans: [], participants: [{ id: "bea", name: "Bea" }],
        validity: { version: "conversation-fact-validity/v1", basis: "source-reported", subjectKey: subjectId, attributeKey: "state:residence.city", valueKey: JSON.stringify([object.toLowerCase(), false]), validFrom: closed ? t1 : t2,
          ...(closed ? { validTo: t2, supersededBy: "current", closureReason: correction ? "correction" : "update" } : {}) } } } };
}
const row = (record: MemoryRecord, score = 1): MemorySearchResult => ({ record, score });
const ids = (rows: readonly MemorySearchResult[]) => rows.map((r) => r.record.id);
const query = (retrieval: MemoryRetrievalPolicy = {}): MemoryQuery => ({ text: "Bea lives", scopes: ["user"], ownerId: "owner", agentId: "agent", limit: 10,
  now: "2026-11-09T12:00:00.000Z",
  retrieval: { mode: "keyword", strategy: "off", answerTimeSelection: false, replyPromotion: false, includeDiagnostics: true, answerFromRecalledEvidence: true, ...retrieval } });
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

for (const backend of ["memory", "file"] as const) describe(`${backend}: family-local validity preference`, () => {
  async function store() {
    const options = { embedder: null, graph: false, lexical: false, writeGate: false } as const;
    if (backend === "memory") return new InMemoryMemoryStore(options);
    const dir = await mkdtemp(path.join(tmpdir(), "fact-read-")); dirs.push(dir);
    return new FileMemoryStore(path.join(dir, "memory.json"), options);
  }
  async function seed(s: InMemoryMemoryStore | FileMemoryStore) {
    const current = await s.put(fact("current"));
    const oldInput = fact("old", true), f = oldInput.metadata!.fact as JsonObject;
    const old = await s.put({ ...oldInput, metadata: { ...oldInput.metadata, fact: { ...f, validity: { ...f.validity as JsonObject, supersededBy: current.id } } } });
    return { old, current };
  }
  it("runs before every final cut without changing scores or membership", async () => {
    const s = await store(), { old, current } = await seed(s);
    for (const mode of ["keyword", "hybrid"] as const) for (const replyPromotion of [false, true]) for (const boundedQueryVariants of ["off", "fast"] as const) for (const selectionRerank of ["off", "deterministic-v1", "learned-v1"] as const) {
      const q = query({ mode, replyPromotion, boundedQueryVariants, selectionRerank });
      const off = await s.search({ ...q, retrieval: { ...q.retrieval, conversationFactValidity: "off" } });
      const on = await s.search(q);
      expect(new Set(ids(on))).toEqual(new Set(ids(off)));
      expect(on.map((r) => [r.record.id, r.score, r.signals]).sort()).toEqual(off.map((r) => [r.record.id, r.score, r.signals]).sort());
      expect(ids(on)).toEqual([current.id, old.id]);
      expect(ids(await s.search({ ...q, limit: 1 }))).toEqual([current.id]);
    }
    expect(ids(await s.search({ ...query({ conversationFactValidity: "off" }), limit: 1 }))).toEqual([old.id]);
  });
  it("honors used-to history and an explicitly selected historical singleton", async () => {
    const s = await store(), { old, current } = await seed(s);
    expect(ids(await s.search({ ...query(), text: "Where did Bea used to live?", limit: 1 }))).toEqual([old.id]);
    expect(ids(await s.search({ ...query({ conversationFactValidity: "current" }), text: "Bea previously", limit: 1 }))).toEqual([current.id]);
    expect(ids(await s.search({ ...query({ conversationFactValidity: "history" }), limit: 1 }))).toEqual([old.id]);
    let seen: MemorySelectionRequest | undefined;
    const select = vi.fn(async (request: MemorySelectionRequest) => { seen = request; return { text: `[${request.candidates.find((c) => c.ref === old.id)!.id}]` }; });
    const selected = await s.search({ ...query({ answerTimeSelection: true, selectionPool: 50 }), limit: 1 }, { selector: { select } });
    expect(select).toHaveBeenCalledTimes(1); expect(ids(selected)).toEqual([old.id]);
    expect(seen!.candidates.length).toBeLessThanOrEqual(50);
    expect(seen!.candidates.find((c) => c.ref === old.id)!.content).toContain(`previous-reported valid-from=${t1} valid-to=${t2}`);
    expect(seen!.candidates.find((c) => c.ref === current.id)!.content).toContain("source-reported-current");
    expect(seen!.candidates.find((c) => c.ref === old.id)!.content).not.toContain(current.id);
    const both = await s.search(query({ answerTimeSelection: true }), { selector: { select: async (request) => ({ text: `[${request.candidates.map((c) => c.id).join(",")}]` }) } });
    expect(ids(both)).toEqual([current.id, old.id]);
  });
  it("keeps fact/support units whole through selection and drops a deleted member during await", async () => {
    const s = await store();
    async function supported(closed: boolean, successor?: string) {
      const original = fact(closed ? "old" : "current", closed);
      const raw = await s.put({ ...original, kind: "episodic", metadata: { source: original.metadata!.source! } });
      const f = original.metadata!.fact as JsonObject;
      const saved = await s.put({ ...original, content: closed ? "It is Elmport." : "It is Pinehaven.", metadata: { ...original.metadata,
        fact: { ...f, sourceRecordIds: [raw.id], sourceTurnIds: [closed ? "old" : "new"], sourceSpans: [{ recordId: raw.id, start: 0, end: raw.content.length, quote: raw.content }],
          validity: { ...f.validity as JsonObject, ...(successor === undefined ? {} : { supersededBy: successor }) } } } });
      return { raw, saved };
    }
    const current = await supported(false), old = await supported(true, current.saved.id);
    // A dated single-subject query enables the existing bounded support-nomination path;
    // plain "Bea lives" deliberately has no candidate plan and cannot fetch these anaphoric facts.
    const baseQuery = { ...query({ boundedQueryVariants: "fast", answerTimeSelection: true, selectionPool: 50 }),
      text: "Where does Bea live on 2023-06-02?" };
    const shortPoolSelect = vi.fn(async () => ({ text: "[]" }));
    const shortPool = await s.search(baseQuery, { selector: { select: shortPoolSelect } });
    // Four admitted rows fit the ten-slot cut: the existing no-extra-call shortcut must stay intact.
    expect(shortPoolSelect).not.toHaveBeenCalled();
    expect(new Set(ids(shortPool))).toEqual(new Set([current.raw.id, current.saved.id, old.raw.id, old.saved.id]));
    for (const landmark of ["library", "park"]) await s.put({ scope: "user", ownerId: "owner", agentId: "agent",
      kind: "episodic", content: `Bea lives near a ${landmark}.`, tags: [], importance: 0.1 });
    // Six relevant rows exceed five slots, but both two-record units still fit. Do not force a
    // production call for a short pool just to exercise the selector-await/live-membership seam.
    const q = { ...baseQuery, limit: 5 };
    const selectGroups = (request: MemorySelectionRequest) => {
      const facts = request.candidates.filter((c) => c.ref === current.saved.id || c.ref === old.saved.id);
      return { text: `[${[...facts, ...request.candidates].map((c) => c.id).join(",")}]` };
    };
    const select = vi.fn(async (request: MemorySelectionRequest) => selectGroups(request));
    const rows = await s.search(q, { selector: { select } });
    expect(select).toHaveBeenCalledTimes(1);
    const request = select.mock.calls[0]![0];
    expect(request.candidates).toHaveLength(6);
    expect(request.candidates.length).toBeGreaterThan(request.limit);
    expect(request.candidates.length).toBeLessThanOrEqual(50);
    expect(request.candidates.find((c) => c.ref === current.saved.id)?.content).toContain("source-reported-current");
    expect(request.candidates.find((c) => c.ref === old.saved.id)?.content).toContain("previous-reported");
    expect(rows).toHaveLength(q.limit); expect(rows.length).toBeLessThanOrEqual(10);
    expect(new Set(ids(rows)).size).toBe(rows.length);
    expect(rows.find((r) => r.record.id === current.saved.id)?.dialogueGroup?.recordIds).toEqual([current.raw.id, current.saved.id]);
    expect(rows.find((r) => r.record.id === old.saved.id)?.dialogueGroup?.recordIds).toEqual([old.raw.id, old.saved.id]);
    expect(ids(rows).indexOf(current.saved.id)).toBeLessThan(ids(rows).indexOf(old.saved.id));
    for (const r of rows) for (const id of r.dialogueGroup?.recordIds ?? []) expect(ids(rows)).toContain(id);
    let release!: () => void, started!: () => void;
    const pause = new Promise<void>((resolve) => { release = resolve; }), entered = new Promise<void>((resolve) => { started = resolve; });
    const pending = s.search(q, { selector: { select: async (request) => { started(); await pause; return selectGroups(request); } } });
    await entered; await s.delete(current.raw.id); release();
    const live = await pending;
    expect(ids(live)).not.toContain(current.raw.id); expect(ids(live)).not.toContain(current.saved.id);
    const pack = buildContextPack(rows, { answerFromRecalledEvidence: true, strictBudget: true, tokenBudget: 180, maxEntries: 10 });
    expect(pack.totalEstimatedTokens).toBeLessThanOrEqual(180);
    for (const entry of pack.entries) for (const id of entry.dialogueGroup?.recordIds ?? []) expect(pack.entries.map((e) => e.record.id)).toContain(id);
  });
  it("retains baseline exact/asOf membership and never revives filtered evidence", async () => {
    const s = await store(), { old } = await seed(s);
    for (const patch of [{ retrieval: { ...query().retrieval, mode: "exact" as const } }, { text: '"Bea lives"' }, { text: old.id }, { asOf: { validTime: "2023-07-01T00:00:00.000Z" } }]) {
      const q = { ...query(), ...patch };
      expect(ids(await s.search(q))).toEqual(ids(await s.search({ ...q, retrieval: { ...q.retrieval, conversationFactValidity: "off" } })));
    }
    const wrong = await s.put({ ...fact("foreign"), ownerId: "other" });
    const expired = await s.put({ ...fact("expired"), metadata: { ...fact("expired").metadata, expiresAt: "2001-01-01T00:00:00Z" } });
    const quarantined = await s.put({ ...fact("quarantined"), metadata: { ...fact("quarantined").metadata, omegaQuarantine: { quarantined: true } } });
    const temporal = await s.put({ ...fact("temporal"), metadata: { ...fact("temporal").metadata, omegaTemporal: {
      protocol: "omega-memory-temporal/v1", validFrom: t1, validTo: t2, recordedAt: t1, coverage: "asserted" } } });
    const found = await s.search(query());
    for (const excluded of [wrong, expired, quarantined, temporal]) expect(ids(found)).not.toContain(excluded.id);
    expect((await s.search({ ...query(), kinds: ["preference"] })).length).toBe(0);
    expect((await s.search({ ...query(), tags: ["unmatched"] })).length).toBe(0);
    const getter = vi.fn(() => "history");
    const retrieval = Object.defineProperty({ ...query().retrieval, strategy: "auto" as const }, "conversationFactValidity", { get: getter, enumerable: true });
    const ownOff = { ...query(), retrieval: { ...query().retrieval, strategy: "auto" as const, conversationFactValidity: "off" as const } };
    expect(ids(await s.search({ ...query(), retrieval }))).toEqual(ids(await s.search(ownOff)));
    expect(getter).not.toHaveBeenCalled();
  });
});

describe("pure permutation and rendered budget", () => {
  it("moves only single-fact family units and leaves unrelated positions and internal order intact", () => {
    const old = row(fact("old", true)), current = row(fact("current")), unrelated = row({ ...fact("job"), metadata: {} });
    const raw = row({ ...fact("raw"), kind: "episodic", metadata: {} });
    const group = { anchorId: "old", recordIds: ["old", "raw"] };
    const rows = [{ ...old, dialogueGroup: group }, { ...raw, dialogueGroup: group }, unrelated, current];
    const result = applyConversationFactValidityPreference(rows, query());
    expect(ids(result)).toEqual(["current", "job", "old", "raw"]);
    expect(result[2]).toBe(rows[0]); expect(result[3]).toBe(rows[1]);
    expect(ids(applyConversationFactValidityPreference([current, old], { ...query(), text: "Bea pastor" }))).toEqual(["current", "old"]);
    const competing = { anchorId: "old", recordIds: ["old", "current"] };
    expect(ids(applyConversationFactValidityPreference([{ ...old, dialogueGroup: competing }, { ...current, dialogueGroup: competing }], query()))).toEqual(["old", "current"]);
  });
  it("orders closed history by closure time, keeps ties stable, and rejects inconsistent visible cycles", () => {
    const t3 = "2023-06-03T10:00:00.000Z";
    const old = fact("old", true), next = fact("current"), f = next.metadata!.fact as JsonObject;
    const middle: MemoryRecord = { ...next, metadata: { ...next.metadata, fact: { ...f, validity: {
      ...f.validity as JsonObject, validTo: t3, supersededBy: "later", closureReason: "update" } } } };
    const rows = [row(old), row(middle)];
    expect(ids(applyConversationFactValidityPreference(rows, query({ conversationFactValidity: "history" })))).toEqual(["current", "old"]);
    const tied = row({ ...old, id: "tie" });
    expect(ids(applyConversationFactValidityPreference([row(old), tied], query({ conversationFactValidity: "history" })))).toEqual(["old", "tie"]);
    const cycle = { ...middle, metadata: { ...middle.metadata, fact: { ...middle.metadata!.fact as JsonObject,
      validity: { ...(middle.metadata!.fact as JsonObject).validity as JsonObject, supersededBy: old.id } } } };
    expect(ids(applyConversationFactValidityPreference([row(old), row(cycle)], query({ conversationFactValidity: "history" })))).toEqual(["old", "current"]);
  });
  it("counts every validity character, citation and separator under strict and overflow budgets", () => {
    const rows = [row(fact("old", true, true)), row(fact("current"))];
    const pack = buildContextPack(rows, { answerFromRecalledEvidence: true }), text = renderContextPack(pack);
    expect(text).toContain(`previous-reported corrected valid-from=${t1} valid-to=${t2}`);
    expect(text).toContain(`source-reported-current valid-from=${t2}`);
    expect(text).toContain("mem:old"); expect(text).toContain("Bea lives in Elmport.");
    expect(pack.totalEstimatedTokens).toBe(Math.ceil(text.length / 4));
    const strict = buildContextPack(rows, { answerFromRecalledEvidence: true, tokenBudget: 30, strictBudget: true });
    expect(strict.totalEstimatedTokens).toBeLessThanOrEqual(30);
    const overflow = buildContextPack(rows, { answerFromRecalledEvidence: true, tokenBudget: 1 }); expect(overflow.entries).toHaveLength(1); expect(overflow.overflowTokens).toBeGreaterThan(0);
    const small = row({ ...fact("small"), content: "Tea.", metadata: {} });
    const large = row({ ...fact("large", true), content: "Bea ".repeat(400) });
    const fitted = buildContextPack([small, large, { ...small, record: { ...small.record, id: "last" } }], { answerFromRecalledEvidence: true, tokenBudget: 100, strictBudget: true });
    expect(fitted.entries.map((r) => r.record.id)).toEqual(["small", "last"]);
  });
  it("uses own data policy only, never accessors, and ignores malformed or cross-binding families", () => {
    const rows = [row(fact("old", true)), row(fact("current"))];
    expect(ids(applyConversationFactValidityPreference(rows, query()))).toEqual(["current", "old"]);
    expect(applyConversationFactValidityPreference(rows, query({ conversationFactValidity: "off" }))).toBe(rows);
    const getter = vi.fn(() => "current");
    const retrieval = Object.defineProperty({}, "conversationFactValidity", { get: getter });
    expect(applyConversationFactValidityPreference(rows, { ...query(), retrieval })).toBe(rows); expect(getter).not.toHaveBeenCalled();
    expect(applyConversationFactValidityPreference(rows, { ...query(), retrieval: Object.create({ conversationFactValidity: "history" }) })).toBe(rows);
    expect(ids(applyConversationFactValidityPreference([rows[0]!, row({ ...fact("current"), agentId: "other" })], query()))).toEqual(["old", "current"]);
    const malformed = fact("old", true); (malformed.metadata!.fact as JsonObject).validity = { version: "unknown" };
    expect(ids(applyConversationFactValidityPreference([row(malformed), rows[1]!], query()))).toEqual(["old", "current"]);
  });
});
