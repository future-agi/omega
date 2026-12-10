import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "../stores/memory.js";
import { readConversationFactValidity } from "../extract/conversation-facts.js";
import type { ConversationFactWriter } from "../extract/types.js";
import { ingestMemoryConversation, writeAcceptedConversationFacts, type MemoryConversationStore } from "./pipeline.js";
import type { MemoryConversation, MemoryDocumentBinding } from "./types.js";
import type { MemoryRecord } from "../types.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const binding: MemoryDocumentBinding = { scope: "user", ownerId: "owner", orgId: "org", workspaceId: "workspace", agentId: "agent", sessionId: "tenant" };
function conversation(value: string, day: number, turnIndex = day, bound = binding): MemoryConversation {
  return { conversationId: "conversation-a", sessionId: "source", binding: bound, participants: [{ id: "bea", name: "Bea" }],
    turns: [{ turnId: `turn-${turnIndex}`, turnIndex, speaker: "bea", role: "user", content: `Bea reports ${value}.`, timestamp: `2023-06-${String(day).padStart(2, "0")}T10:00:00Z` }] };
}
function writer(value: string, relation = "state:residence.city", assertionStatus = "asserted", content = `Bea reports ${value}.`): ConversationFactWriter {
  return async (input) => { const s = input.sources.at(-1)!; return { facts: [{ subject: "Bea", subjectId: "bea", relation, object: value,
    content, kind: relation.includes("preference") ? "preference" : "semantic", assertionStatus, event: false, negated: false,
    supports: [{ recordId: s.recordId, start: s.start, end: s.end, quote: s.content }] }] }; };
}
function anonymousWriter(value: string): ConversationFactWriter {
  return async (input) => { const s = input.sources.at(-1)!; return { facts: [{ subject: "Bea", relation: "state:residence.city", object: value,
    content: `Bea reports ${value}.`, kind: "semantic", assertionStatus: "asserted", event: false, negated: false,
    supports: [{ recordId: s.recordId, start: s.start, end: s.end, quote: s.content }] }] }; };
}
const factRows = async (store: MemoryConversationStore) => (await store.list()).filter((r) => r.metadata?.fact !== undefined);
const state = readConversationFactValidity;
const stamp = (day: number) => `2023-06-${String(day).padStart(2, "0")}T10:00:00.000Z`;
function port(s: Pick<InMemoryMemoryStore, "put" | "list" | "delete" | "applyConsolidationWrite">): MemoryConversationStore {
  return { put: s.put.bind(s), list: s.list.bind(s), delete: s.delete.bind(s), applyConsolidationWrite: s.applyConsolidationWrite.bind(s) };
}
for (const backend of ["memory", "file"] as const) describe(`${backend}: non-destructive reported state updates`, () => {
  async function store() {
    const options = { embedder: null, graph: false, lexical: false, writeGate: false } as const;
    if (backend === "memory") return { s: new InMemoryMemoryStore(options) };
    const dir = await mkdtemp(path.join(tmpdir(), "fact-update-")); dirs.push(dir);
    const file = path.join(dir, "memory.json");
    return { s: new FileMemoryStore(file, options), file };
  }
  it("keeps content, sources, metadata, and raw IDs while closing only at successor source time", async () => {
    const { s, file } = await store(); const remove = vi.spyOn(s, "delete");
    const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport"), writeGate: false });
    const original = a.factRecords[0]!;
    await s.applyConsolidationWrite({ ...original, metadata: { ...original.metadata, unrelated: "keep" } });
    const before = (await factRows(s))[0]!;
    const b = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s, factWriter: writer("Pinehaven"), writeGate: false });
    const rows = await factRows(s), old = rows.find((r) => r.id === before.id)!, current = rows.find((r) => r.id !== before.id)!;
    expect(state(old)).toMatchObject({ validFrom: stamp(1), validTo: stamp(2), supersededBy: current.id, closureReason: "update" });
    expect(state(current)?.validTo).toBeUndefined();
    const withoutValidity = (r: MemoryRecord) => { const copy = JSON.parse(JSON.stringify(r)); delete copy.updatedAt; delete copy.metadata.fact.validity; return copy; };
    expect(withoutValidity(old)).toEqual(withoutValidity(before));
    expect((await s.list()).map((r) => r.id)).toEqual(expect.arrayContaining([...a.rawRecords, ...b.rawRecords].map((r) => r.id)));
    expect(remove).not.toHaveBeenCalled();
    if (file !== undefined) expect(await factRows(new FileMemoryStore(file, { embedder: null, graph: false, lexical: false, writeGate: false }))).toEqual(rows);
  });
  for (const windows of [undefined, "all"] as const) it(`closes the older state when the writer omits subjectId${windows === undefined ? "" : " (factWindows all)"}`, async () => {
    const { s } = await store();
    const extra = windows === undefined ? {} : { factWindows: windows };
    await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: anonymousWriter("Elmport"), writeGate: false, ...extra });
    await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s, factWriter: anonymousWriter("Pinehaven"), writeGate: false, ...extra });
    const rows = (await factRows(s)).sort((x, y) => (state(x)?.validFrom ?? "").localeCompare(state(y)?.validFrom ?? ""));
    expect(rows).toHaveLength(2);
    expect(state(rows[0]!)?.subjectKey).toBe(state(rows[1]!)?.subjectKey);
    expect(state(rows[0]!)).toMatchObject({ validTo: stamp(2), supersededBy: rows[1]!.id, closureReason: "update" });
  });
  it("retains A to B to A episodes, exact replay, and current support union", async () => {
    const { s } = await store();
    const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s, factWriter: writer("Pinehaven") });
    await ingestMemoryConversation(conversation("Elmport", 3), { store: s, factWriter: writer("Elmport") });
    const rows = (await factRows(s)).sort((x, y) => state(x)!.validFrom.localeCompare(state(y)!.validFrom));
    expect(rows).toHaveLength(3); expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    expect(state(rows[0]!)?.supersededBy).toBe(rows[1]!.id); expect(state(rows[1]!)?.supersededBy).toBe(rows[2]!.id);
    expect((rows[0]!.metadata!.fact as { canonicalKey: string }).canonicalKey).toBe((rows[2]!.metadata!.fact as { canonicalKey: string }).canonicalKey);
    expect(await writeAcceptedConversationFacts(a.rawRecords, { store: s, factWriter: writer("Elmport") })).toEqual([]);
    expect((await ingestMemoryConversation(conversation("Elmport", 3), { store: s, factWriter: writer("Elmport") })).factRecords).toEqual([]);
    for (let day = 4; day <= 14; day++) await ingestMemoryConversation(conversation("Elmport", day), { store: s, factWriter: writer("Elmport") });
    const final = await factRows(s), current = final.find((r) => r.id === rows[2]!.id)!;
    expect(final).toHaveLength(3); expect(state(current)?.validFrom).toBe(stamp(3));
    expect((current.metadata!.fact as { sourceRecordIds: string[] }).sourceRecordIds).toHaveLength(8);
    expect((current.metadata!.fact as { sourceSpans: unknown[] }).sourceSpans.length).toBeLessThanOrEqual(24);
    expect(state(final.find((r) => r.id === rows[0]!.id)!)?.supersededBy).toBe(rows[1]!.id);
  });
  it("retains a June-2 backfill without closing an episode corroborated on June 3", async () => {
    const { s, file } = await store();
    const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    const corroboration = await ingestMemoryConversation(conversation("Elmport", 3), { store: s, factWriter: writer("Elmport") });
    const before = (await factRows(s))[0]!;
    expect(before.id).toBe(a.factRecords[0]!.id);
    expect((before.metadata!.fact as { sourceRecordIds: string[] }).sourceRecordIds).toContain(corroboration.rawRecords[0]!.id);
    const update = vi.spyOn(s, "applyConsolidationWrite");
    const backfill = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s, factWriter: writer("Pinehaven") });
    const rows = await factRows(s), old = rows.find((r) => r.id === before.id)!, observation = rows.find((r) => r.id !== before.id)!;
    expect(rows).toHaveLength(2); expect(old).toEqual(before);
    expect(state(old)).toMatchObject({ validFrom: stamp(1) }); expect(state(old)?.validTo).toBeUndefined();
    expect(state(observation)).toBeUndefined(); expect(observation.metadata!.fact).not.toHaveProperty("validity");
    expect(observation.content).toBe("Bea reports Pinehaven."); expect(backfill.factRecords.map((r) => r.id)).toEqual([observation.id]);
    expect(await writeAcceptedConversationFacts(backfill.rawRecords, { store: s, factWriter: writer("Pinehaven") })).toEqual([]);
    expect(update).not.toHaveBeenCalled();
    expect((await s.list()).map((r) => r.id)).toEqual(expect.arrayContaining([...a.rawRecords, ...corroboration.rawRecords, ...backfill.rawRecords].map((r) => r.id)));
    if (file !== undefined) expect(await factRows(new FileMemoryStore(file, { embedder: null, graph: false, lexical: false, writeGate: false }))).toEqual(rows);
  });
  it("checks corroborating turn order and still closes a strictly later chronological update", async () => {
    for (const laterTurn of [2, 4]) {
      const { s } = await store();
      const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
      await ingestMemoryConversation(conversation("Elmport", 3), { store: s, factWriter: writer("Elmport") });
      await ingestMemoryConversation(conversation("Pinehaven", 4, laterTurn), { store: s, factWriter: writer("Pinehaven") });
      const rows = await factRows(s), old = rows.find((r) => r.id === a.factRecords[0]!.id)!, next = rows.find((r) => r.id !== old.id)!;
      expect(rows).toHaveLength(2);
      if (laterTurn === 2) { expect(state(old)?.validTo).toBeUndefined(); expect(state(next)).toBeUndefined(); }
      else { expect(state(old)).toMatchObject({ validFrom: stamp(1), validTo: stamp(4), supersededBy: next.id }); expect(state(next)?.validFrom).toBe(stamp(4)); }
    }
  });
  it("abstains when bounded support caps have discarded a newer corroboration", async () => {
    const { s } = await store();
    for (let day = 1; day <= 8; day++) await ingestMemoryConversation(conversation("Elmport", day), { store: s, factWriter: writer("Elmport") });
    const omitted = await ingestMemoryConversation(conversation("Elmport", 10), { store: s, factWriter: writer("Elmport") });
    const before = (await factRows(s))[0]!, supports = before.metadata!.fact as { sourceRecordIds: string[]; sourceSpans: unknown[] };
    expect(supports.sourceRecordIds).toHaveLength(8); expect(supports.sourceRecordIds).not.toContain(omitted.rawRecords[0]!.id);
    expect(supports.sourceSpans.length).toBeLessThanOrEqual(24);
    const update = vi.spyOn(s, "applyConsolidationWrite");
    const b = await ingestMemoryConversation(conversation("Pinehaven", 9), { store: s, factWriter: writer("Pinehaven") });
    const rows = await factRows(s); expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === before.id)).toEqual(before); expect(state(b.factRecords[0]!)).toBeUndefined();
    expect(await writeAcceptedConversationFacts(b.rawRecords, { store: s, factWriter: writer("Pinehaven") })).toEqual([]);
    expect(update).not.toHaveBeenCalled();
  });
  it("repairs interrupted closure after a canonical-identical paraphrase without rewriting content", async () => {
    const { s, file } = await store(), p = port(s);
    const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    const close = vi.fn(p.applyConsolidationWrite!).mockRejectedValueOnce(new Error("closure interrupted")); p.applyConsolidationWrite = close;
    const b = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: p, factStoreKey: s, factWriter: writer("Pinehaven") });
    expect((await factRows(s)).every((r) => state(r)?.validTo === undefined)).toBe(true); expect(close).toHaveBeenCalledTimes(1);
    const retained = b.factRecords[0]!;
    expect(retained.metadata!.fact).toHaveProperty("acceptedContent.version", "conversation-fact-content/v1");
    // Reopen file storage to ensure the acceptance binding is durable, not queue-local state.
    const live = file === undefined ? s : new FileMemoryStore(file, { embedder: null, graph: false, lexical: false, writeGate: false });
    const retryPort = port(live), retryClose = vi.fn(retryPort.applyConsolidationWrite!); retryPort.applyConsolidationWrite = retryClose;
    const put = vi.spyOn(live, "put"); retryPort.put = live.put.bind(live);
    const paraphrase = writer("Pinehaven", "state:residence.city", "asserted", "Bea lives in Pinehaven.");
    const repaired = await writeAcceptedConversationFacts(b.rawRecords, { store: retryPort, factStoreKey: live, factWriter: paraphrase });
    expect(repaired.map((r) => r.id)).toEqual([a.factRecords[0]!.id]);
    expect(state(repaired[0]!)).toMatchObject({ validTo: stamp(2), supersededBy: retained.id });
    expect((await factRows(live)).find((r) => r.id === retained.id)).toEqual(retained);
    expect(put).not.toHaveBeenCalled(); expect(retryClose).toHaveBeenCalledTimes(1);
    expect(await writeAcceptedConversationFacts(b.rawRecords, { store: retryPort, factStoreKey: live, factWriter: paraphrase })).toEqual([]);
    expect(retryClose).toHaveBeenCalledTimes(1); expect(await factRows(live)).toHaveLength(2);
  });
  it("refuses transformed successor content even when a retry completion matches the transformation", async () => {
    const { s } = await store(), p = port(s);
    const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    const raw = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s });
    const close = vi.fn(p.applyConsolidationWrite!); p.applyConsolidationWrite = close;
    p.put = (candidate) => s.put({ ...candidate, content: "Bea lives in Pinehaven." });
    await writeAcceptedConversationFacts(raw.rawRecords, { store: p, factWriter: writer("Pinehaven") });
    const put = vi.fn(p.put); p.put = put;
    for (const content of ["Bea reports Pinehaven.", "Bea lives in Pinehaven."]) {
      expect(await writeAcceptedConversationFacts(raw.rawRecords, { store: p,
        factWriter: writer("Pinehaven", "state:residence.city", "asserted", content) })).toEqual([]);
    }
    expect(close).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled(); expect(await factRows(s)).toHaveLength(2);
    expect(state((await factRows(s)).find((r) => r.id === a.factRecords[0]!.id)!)?.validTo).toBeUndefined();
  });
  it("does not repair a closure across newer corroboration retained after the failed attempt", async () => {
    const { s } = await store(), p = port(s);
    const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    p.applyConsolidationWrite = vi.fn(p.applyConsolidationWrite!).mockRejectedValueOnce(new Error("closure interrupted"));
    const b = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: p, factStoreKey: s, factWriter: writer("Pinehaven") });
    await ingestMemoryConversation(conversation("Elmport", 3), { store: s, factWriter: writer("Elmport") });
    const close = vi.spyOn(s, "applyConsolidationWrite");
    expect(await writeAcceptedConversationFacts(b.rawRecords, { store: s,
      factWriter: writer("Pinehaven", "state:residence.city", "asserted", "Bea lives in Pinehaven.") })).toEqual([]);
    expect(close).not.toHaveBeenCalled(); expect(await factRows(s)).toHaveLength(2);
    expect(state((await factRows(s)).find((r) => r.id === a.factRecords[0]!.id)!)?.validTo).toBeUndefined();
  });
  it("separates city, employer, role, preference and corrected profile slots", async () => {
    const { s } = await store();
    const relations = ["state:residence.city", "state:employment.primary_employer", "state:employment.primary_role", "state:preference.favorite_drink", "state:profile.birth_year"];
    for (const relation of relations) {
      await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport", relation) });
      await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s, factWriter: writer("Pinehaven", relation, relation.includes("profile") ? "corrected" : "asserted") });
    }
    const rows = await factRows(s); expect(rows).toHaveLength(10);
    for (const relation of relations) {
      const family = rows.filter((r) => state(r)?.attributeKey === relation);
      expect(family).toHaveLength(2);
      expect(state(family.find((r) => state(r)?.validTo !== undefined)!)?.closureReason).toBe(relation.includes("profile") ? "correction" : "update");
    }
  });
});

describe("reported state failure and isolation boundaries", () => {
  const make = () => new InMemoryMemoryStore({ embedder: null, graph: false, lexical: false, writeGate: false });
  it("repairs a failed closure before the unchanged-support early return", async () => {
    const s = make(), p = port(s);
    await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    const update = vi.fn(p.applyConsolidationWrite!).mockRejectedValueOnce(new Error("closure interrupted")); p.applyConsolidationWrite = update;
    const b = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: p, factStoreKey: s, factWriter: writer("Pinehaven") });
    expect(await factRows(s)).toHaveLength(2); expect((await factRows(s)).every((r) => state(r)?.validTo === undefined)).toBe(true);
    const put = vi.spyOn(s, "put");
    const repaired = await writeAcceptedConversationFacts(b.rawRecords, { store: p, factStoreKey: s, factWriter: writer("Pinehaven") });
    expect(repaired).toHaveLength(1); expect(state(repaired[0]!)?.supersededBy).toBe(b.factRecords[0]!.id);
    expect(put).not.toHaveBeenCalled(); expect(update).toHaveBeenCalledTimes(2);
    expect(await writeAcceptedConversationFacts(b.rawRecords, { store: p, factStoreKey: s, factWriter: writer("Pinehaven") })).toEqual([]);
    expect(update).toHaveBeenCalledTimes(2);
  });
  it("requires a surviving untransformed successor, and falls back without a metadata capability", async () => {
    for (const fault of ["throw", "transform", "disappear", "unsupported"] as const) {
      const s = make(), p = port(s);
      const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
      const raw = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s });
      const close = vi.fn(p.applyConsolidationWrite!); p.applyConsolidationWrite = close;
      if (fault === "unsupported") delete p.applyConsolidationWrite;
      else p.put = async (candidate) => {
        if (fault === "throw") throw new Error("put refused");
        const saved = await s.put(fault === "transform" ? { ...candidate, content: "Different content." } : candidate);
        if (fault === "disappear") await s.delete(saved.id);
        return saved;
      };
      await writeAcceptedConversationFacts(raw.rawRecords, { store: p, factWriter: writer("Pinehaven") });
      expect(state((await factRows(s)).find((r) => r.id === a.factRecords[0]!.id)!)?.validTo).toBeUndefined();
      expect(close).not.toHaveBeenCalled();
    }
  });
  it("does not close on abort during put or delete a successor after closure dispatch", async () => {
    for (const stage of ["put", "closure"] as const) {
      const s = make(), p = port(s), controller = new AbortController();
      await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
      const raw = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s });
      let release!: () => void, entered!: () => void;
      const paused = new Promise<void>((resolve) => { release = resolve; }), started = new Promise<void>((resolve) => { entered = resolve; });
      const close = vi.fn(async (record: Parameters<NonNullable<MemoryConversationStore["applyConsolidationWrite"]>>[0]) => {
        entered(); await paused; return s.applyConsolidationWrite(record);
      });
      p.applyConsolidationWrite = close;
      if (stage === "put") p.put = async (candidate) => { entered(); await paused; return s.put(candidate); };
      const remove = vi.spyOn(s, "delete");
      // Bind after spying, so the wrapper observes any scoped cleanup.
      p.delete = s.delete.bind(s);
      const pending = writeAcceptedConversationFacts(raw.rawRecords, { store: p, signal: controller.signal, factWriter: writer("Pinehaven"), factTimeoutMs: 10000 });
      await started; controller.abort(); release(); await pending;
      const rows = await factRows(s);
      if (stage === "put") { expect(close).not.toHaveBeenCalled(); expect(rows).toHaveLength(1); }
      else { expect(remove).not.toHaveBeenCalled(); expect(rows).toHaveLength(2); expect(rows.some((r) => r.id === state(rows.find((r) => state(r)?.validTo !== undefined)!)?.supersededBy)).toBe(true); }
      expect((await s.list()).some((r) => r.id === raw.rawRecords[0]!.id)).toBe(true);
    }
  });
  it("keeps every binding dimension and independent store outside the update family", async () => {
    const s = make();
    for (const key of ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const) {
      await ingestMemoryConversation(conversation("Elmport", 1, 1, { ...binding, [key]: "other" }), { store: s, factWriter: writer("Elmport") });
    }
    const other = make(); await ingestMemoryConversation(conversation("Elmport", 1), { store: other, factWriter: writer("Elmport") });
    await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s, factWriter: writer("Pinehaven") });
    expect((await factRows(s)).filter((r) => state(r)?.validTo !== undefined)).toHaveLength(1);
    expect((await factRows(other)).every((r) => state(r)?.validTo === undefined)).toBe(true);
  });
  it("abstains on equal times, backfills, reversed turn order and ambiguous open states", async () => {
    for (const mode of ["equal", "backfill", "reversed", "multiple"] as const) {
      const s = make();
      const first = await ingestMemoryConversation(conversation("Elmport", 2, 2), { store: s, factWriter: writer("Elmport") });
      if (mode === "multiple") await ingestMemoryConversation(conversation("tea", 2, 3), { store: s, factWriter: writer("tea") });
      const next = conversation("Pinehaven", mode === "equal" ? 2 : mode === "backfill" ? 1 : 3, mode === "reversed" ? 1 : 4);
      await ingestMemoryConversation(next, { store: s, factWriter: writer("Pinehaven") });
      expect(state((await factRows(s)).find((r) => r.id === first.factRecords[0]!.id)!)?.validTo).toBeUndefined();
    }
    const control = make(); await ingestMemoryConversation(conversation("Elmport", 1), { store: control, factWriter: writer("Elmport") });
    await ingestMemoryConversation(conversation("Pinehaven", 2), { store: control, factWriter: writer("Pinehaven") });
    expect((await factRows(control)).some((r) => state(r)?.validTo !== undefined)).toBe(true);
  });
  it("orders a reversed proposal array by source time and refuses same-instant conflicting successors", async () => {
    const s = make();
    const c = { ...conversation("Elmport", 1), turns: [conversation("Elmport", 1).turns[0]!, conversation("Pinehaven", 2).turns[0]!, conversation("Elmport", 3).turns[0]!] };
    const all: ConversationFactWriter = async (input) => ({ facts: [...input.sources].reverse().map((source) => ({
      subject: "Bea", subjectId: "bea", relation: "state:residence.city", object: source.content.includes("Pinehaven") ? "Pinehaven" : "Elmport",
      content: source.content, kind: "semantic", assertionStatus: "asserted", negated: false, event: false,
      supports: [{ recordId: source.recordId, start: source.start, end: source.end, quote: source.content }] })) });
    await ingestMemoryConversation(c, { store: s, factWriter: all, factWindows: undefined, assistantStatements: false }); // W-ON-1: pin the legacy single window and user-only pass
    const rows = (await factRows(s)).sort((a, b) => state(a)!.validFrom.localeCompare(state(b)!.validFrom));
    expect(rows).toHaveLength(3); expect(state(rows[0]!)?.supersededBy).toBe(rows[1]!.id); expect(state(rows[1]!)?.supersededBy).toBe(rows[2]!.id);
    const conflict = make(); await ingestMemoryConversation(conversation("Elmport", 1), { store: conflict, factWriter: writer("Elmport") });
    const equal = { ...conversation("Pinehaven", 2), turns: [conversation("Pinehaven", 2).turns[0]!, conversation("Elmport", 2, 3).turns[0]!] };
    await ingestMemoryConversation(equal, { store: conflict, factWriter: all, factWindows: undefined, assistantStatements: false }); // W-ON-1: legacy single window and user-only pass
    expect((await factRows(conflict)).every((r) => state(r)?.validTo === undefined)).toBe(true);
  });
  it("connects source sessions only within one binding and lazily initializes an eligible legacy predecessor", async () => {
    const s = make();
    const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    const old = a.factRecords[0]!, metadata = JSON.parse(JSON.stringify(old.metadata)); delete metadata.fact.validity;
    await s.applyConsolidationWrite({ ...old, metadata });
    await ingestMemoryConversation({ ...conversation("Pinehaven", 2, 0), sessionId: "source-next" }, { store: s, factWriter: writer("Pinehaven") });
    expect(state((await factRows(s)).find((r) => r.id === old.id)!)?.validTo).toBe(stamp(2));
  });
  it("refuses a closure if an accepted raw source disappears during extraction", async () => {
    const s = make(); await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    const raw = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s });
    const update = vi.spyOn(s, "applyConsolidationWrite");
    await writeAcceptedConversationFacts(raw.rawRecords, { store: s, factWriter: async (input) => {
      await s.delete(raw.rawRecords[0]!.id); return writer("Pinehaven")(input);
    } });
    expect(update).not.toHaveBeenCalled(); expect(await factRows(s)).toHaveLength(1);
  });
  it("preserves an existing independent bitemporal envelope and same-value assertion distinctions", async () => {
    const s = make(), p = port(s);
    const envelope = { protocol: "omega-memory-temporal/v1", validFrom: stamp(1), recordedAt: stamp(1), coverage: "asserted" };
    p.put = (record) => s.put(record.metadata?.fact === undefined ? record : { ...record, metadata: { ...record.metadata, omegaTemporal: envelope } });
    const a = await ingestMemoryConversation(conversation("Elmport", 1), { store: p, factWriter: writer("Elmport") });
    await ingestMemoryConversation(conversation("Pinehaven", 2), { store: p, factWriter: writer("Pinehaven") });
    const old = (await factRows(s)).find((r) => r.id === a.factRecords[0]!.id)!;
    expect(old.metadata!.omegaTemporal).toEqual(envelope); expect(state(old)?.validTo).toBe(stamp(2));
    const same = make();
    await ingestMemoryConversation(conversation("Elmport", 1), { store: same, factWriter: writer("Elmport") });
    await ingestMemoryConversation(conversation("Elmport", 2), { store: same, factWriter: writer("Elmport", "state:residence.city", "corrected") });
    await ingestMemoryConversation(conversation("Pinehaven", 3), { store: same, factWriter: writer("Pinehaven") });
    expect(await factRows(same)).toHaveLength(3); expect((await factRows(same)).every((r) => state(r)?.validTo === undefined)).toBe(true);
  });
  it("serializes same-store cooperating updates after their completions", async () => {
    const s = make(); await ingestMemoryConversation(conversation("Elmport", 1), { store: s, factWriter: writer("Elmport") });
    const b = await ingestMemoryConversation(conversation("Pinehaven", 2), { store: s });
    const c = await ingestMemoryConversation(conversation("Elmport", 3), { store: s });
    await Promise.all([writeAcceptedConversationFacts(b.rawRecords, { store: s, factWriter: writer("Pinehaven") }), writeAcceptedConversationFacts(c.rawRecords, { store: s, factWriter: writer("Elmport") })]);
    const rows = await factRows(s); expect(rows).toHaveLength(3); expect(rows.filter((r) => state(r)?.validTo === undefined)).toHaveLength(1);
    expect(rows.filter((r) => state(r)?.validTo !== undefined)).toHaveLength(2);
  });
});
