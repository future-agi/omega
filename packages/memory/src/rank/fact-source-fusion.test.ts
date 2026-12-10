import { describe, expect, it } from "vitest";
import { buildConversationFactValidity, conversationFactValidityJson } from "../extract/conversation-facts.js";
import type { MemoryRecord, MemorySearchResult } from "../types.js";

// Loaded per test so a missing module fails each named test rather than the whole file at import time.
async function fuse(rows: readonly MemorySearchResult[], options?: { k?: number }): Promise<MemorySearchResult[]> {
  const module = (await import("./fact-source-fusion.js")) as {
    fuseConversationFactSources: (rows: readonly MemorySearchResult[], options?: { k?: number }) => MemorySearchResult[];
  };
  return module.fuseConversationFactSources(rows, options);
}

const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);

function record(id: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return { id, scope: "workspace", workspaceId: "w", sessionId: "s", content: id, tags: [], importance: 0,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...extra };
}
function raw(id: string, extra: Partial<MemoryRecord> = {}): MemorySearchResult {
  return { record: record(id, { kind: "episodic", ...extra }), score: 1 };
}
function fact(id: string, sourceRecordIds: unknown, extra: Partial<MemoryRecord> = {}, object?: string): MemorySearchResult {
  return { record: record(id, { kind: "semantic", metadata: { fact: {
    version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted", ...(object === undefined ? {} : { object }),
    sourceRecordIds: sourceRecordIds as string[], sourceTurnIds: [], sourceSpans: [] } }, ...extra }), score: 1 };
}
const factIdsOf = (rows: readonly MemorySearchResult[], id: string): unknown =>
  (rows.find((row) => row.record.id === id)?.signals?.factSourceFusion as { factIds?: unknown } | undefined)?.factIds;

describe("fuseConversationFactSources", () => {
  it("returns the input unchanged when there are no fact rows", async () => {
    const rows = [raw("r1"), raw("r2"), raw("r3")];
    const before = JSON.stringify(rows);
    expect(await fuse(rows)).toEqual(rows);
    expect(JSON.stringify(rows)).toBe(before);
  });

  it("returns the input unchanged when no fact has a present same-binding source", async () => {
    const rows = [raw("r1"), fact("f1", ["absent"]), raw("r2"), fact("f2", ["r1"], { workspaceId: "other" }), fact("f3", [])];
    expect(await fuse(rows)).toEqual(rows);
  });

  it("folds a fact into its source turn and records the fact id on the source row signals", async () => {
    const rows = [raw("r1"), { ...raw("r2"), signals: { lexical: 2 } }, fact("f1", ["r2"])];
    const out = await fuse(rows);
    expect(ids(out)).toEqual(["r2", "r1"]);
    expect(out[0]?.signals).toEqual({ lexical: 2, factSourceFusion: { factIds: ["f1"] } });
    expect(out[0]?.score).toBe(1);
    expect(out[1]?.signals).toBeUndefined();
  });

  it("a fact hit lifts its source turn above a higher-ranked raw turn (rrf, position ties)", async () => {
    // Every raw row has the same score: position ties must keep the additive order as the raw leg's ranks.
    const rows = [raw("r1"), raw("r2"), raw("r3"), fact("f1", ["r3"])];
    expect(ids(await fuse(rows))).toEqual(["r3", "r1", "r2"]);
  });

  it("keeps an orphan fact as its own row at its fused position", async () => {
    // The orphan stays in the raw leg at its incoming position; only r2 is credited.
    const rows = [raw("r1"), fact("o1", ["absent"]), raw("r2"), fact("f1", ["r2"])];
    const out = await fuse(rows);
    expect(ids(out)).toEqual(["r2", "r1", "o1"]);
    expect(out.find((row) => row.record.id === "o1")).toEqual(rows[1]);
  });

  it("never folds across bindings (different workspaceId or sessionId)", async () => {
    const rows = [raw("r1"), raw("r2"), fact("fw", ["r2"], { workspaceId: "other" }), fact("fs", ["r2"], { sessionId: "other" }),
      fact("fo", ["r2"], { ownerId: "someone" }), fact("fa", ["r2"], { agentId: "agent" }), fact("fo2", ["r2"], { orgId: "org" }),
      fact("fu", ["r2"], { scope: "user" })];
    expect(await fuse(rows)).toEqual(rows);
  });

  it("output ids are a duplicate-free subset of input ids", async () => {
    // f1 cites two sources; only r3 carries its value ("kiln"), so f1 folds into r3.
    const rows = [raw("r1"), fact("f1", ["r3", "r1"], {}, "kiln"), raw("r2"), fact("o1", ["absent"]), raw("r3", { content: "the kiln" }),
      fact("f2", ["r3"]), fact("f3", ["r2", "r2"]), raw("r4"), fact("fx", ["r4"], { workspaceId: "x" })];
    const out = await fuse(rows);
    const outIds = ids(out);
    expect(new Set(outIds).size).toBe(outIds.length);
    for (const id of outIds) expect(ids(rows)).toContain(id);
    const removed = ids(rows).filter((id) => !outIds.includes(id));
    expect(removed.sort()).toEqual(["f1", "f2", "f3"]);
    expect(outIds).toEqual(expect.arrayContaining(["r1", "r2", "r3", "r4", "o1", "fx"]));
  });

  it("a multi-source fact folds only into a present source that carries its value", async () => {
    const withBoth = [raw("a", { content: "my sister visited" }), raw("b", { content: "she moved to Lisbon" }), fact("f1", ["a", "b"], {}, "Lisbon")];
    const out = await fuse(withBoth);
    expect(ids(out).sort()).toEqual(["a", "b"]);
    expect(factIdsOf(out, "b")).toEqual(["f1"]);
    expect(factIdsOf(out, "a")).toBeUndefined();
    // Only the source without the value is present: the fact stays a row, in order.
    const onlyA = [raw("a", { content: "my sister visited" }), fact("f1", ["a", "b"], {}, "Lisbon")];
    expect(await fuse(onlyA)).toEqual(onlyA);
    // A multi-source fact without an object folds nowhere.
    const noObject = [raw("a"), raw("b"), fact("f1", ["a", "b"])];
    expect(await fuse(noObject)).toEqual(noObject);
  });

  it("ignores accessor, proxy and inherited sourceRecordIds without invoking them", async () => {
    let invoked = 0;
    const accessorFact = fact("fa", []);
    Object.defineProperty((accessorFact.record.metadata as { fact: object }).fact, "sourceRecordIds", {
      enumerable: true, get() { invoked += 1; return ["r1"]; } });
    const inheritedFact = fact("fi", []);
    const factData = (inheritedFact.record.metadata as { fact: Record<string, unknown> }).fact;
    delete factData["sourceRecordIds"];
    Object.setPrototypeOf(factData, { sourceRecordIds: ["r1"] });
    const trap = { get(target: object, key: PropertyKey, receiver: unknown) { invoked += 1; return Reflect.get(target, key, receiver); } };
    const proxyMetadata = fact("fp", ["r1"]);
    const proxied: MemorySearchResult = { ...proxyMetadata, record: { ...proxyMetadata.record, metadata: new Proxy(proxyMetadata.record.metadata as object, trap) as NonNullable<MemoryRecord["metadata"]> } };
    const proxyIds = fact("fq", new Proxy(["r1"], trap));
    const accessorIndex = fact("fg", []);
    const array: string[] = [];
    Object.defineProperty(array, "0", { enumerable: true, get() { invoked += 1; return "r1"; } });
    (accessorIndex.record.metadata as { fact: Record<string, unknown> }).fact["sourceRecordIds"] = array;
    const rows = [raw("r1"), raw("r2"), accessorFact, inheritedFact, proxied, proxyIds, accessorIndex];
    const out = await fuse(rows);
    expect(ids(out)).toEqual(ids(rows));
    expect(invoked).toBe(0);
  });

  it("caps folded fact ids at 8 and ignores sourceRecordIds longer than 8", async () => {
    const facts = Array.from({ length: 10 }, (_, index) => fact(`f${index}`, ["r2"]));
    const tooMany = fact("long", ["r1", "a", "b", "c", "d", "e", "f", "g", "h"]);
    const rows = [raw("r1"), raw("r2"), tooMany, ...facts];
    const out = await fuse(rows);
    expect(factIdsOf(out, "r2")).toEqual(["f0", "f1", "f2", "f3", "f4", "f5", "f6", "f7"]);
    expect(ids(out)).toContain("long");
    expect(factIdsOf(out, "r1")).toBeUndefined();
    expect(ids(out).filter((id) => /^f\d$/u.test(id))).toEqual([]);
  });

  it("a fact row repeated with the same id counts once (first occurrence) in the fact leg and in factIds", async () => {
    // [F(b), F(b), G(c), a, b, c]: F is one fact, so G holds fact rank 2, not 3, and b names F once.
    const once = [fact("F", ["b"]), fact("G", ["c"]), raw("a"), raw("b"), raw("c")];
    const twice = [fact("F", ["b"]), fact("F", ["b"]), fact("G", ["c"]), raw("a"), raw("b"), raw("c")];
    expect(await fuse(twice, { k: 0 })).toEqual(await fuse(once, { k: 0 }));
    expect(factIdsOf(await fuse(twice), "b")).toEqual(["F"]);
    // k = 1 makes G's rank visible: c = 1/5 + 1/3 (rank 2) is above a = 1/2; rank 3 (1/5 + 1/4) would put it below.
    const ranked = [fact("F", ["b"]), fact("F", ["b"]), fact("G", ["c"]), raw("a"), raw("b"), raw("x"), raw("c")];
    expect(ids(await fuse(ranked, { k: 1 }))).toEqual(["b", "c", "a", "x"]);
  });

  it("cross-leg ties keep incoming order, not id order", async () => {
    // zA: raw rank 1 + fact rank 2; yB: raw rank 2 + fact rank 1. Equal fused scores; id order would put yB first.
    const rows = [raw("zA"), raw("yB"), fact("f1", ["yB"]), fact("f2", ["zA"])];
    expect(ids(await fuse(rows))).toEqual(["zA", "yB"]);
  });

  it("all sources of one fact share its rank, and a source credited by several facts keeps its best rank", async () => {
    // k = 0 makes the rank rule visible. Shared rank: a = 1/3 + 1, b = 1/4 + 1, both above r1 = 1.
    // Consecutive per-source ranks would give b = 1/4 + 1/2 and put r1 above it.
    // Both a and b carry the value of f1 ("kiln").
    const shared = [raw("r1"), raw("r2"), raw("a", { content: "kiln a" }), raw("b", { content: "kiln b" }), fact("f1", ["a", "b"], {}, "kiln")];
    expect(ids(await fuse(shared, { k: 0 }))).toEqual(["a", "b", "r1", "r2"]);
    // Best rank: s = 1/3 + 1/2 stays below r1 = 1 (a sum, 1/3 + 1/2 + 1/3, would lift it above).
    const best = [raw("r1"), raw("u"), raw("s"), fact("f1", ["u"]), fact("f2", ["s"]), fact("f3", ["s"])];
    const out = await fuse(best, { k: 0 });
    expect(ids(out)).toEqual(["u", "r1", "s"]);
    expect(factIdsOf(out, "s")).toEqual(["f2", "f3"]);
  });

  /** A fact the validity reader accepts: subjectId, subject, participants and a source timestamp, optionally closed. */
  function validityFact(id: string, sourceRecordIds: string[], close = false, signals?: Record<string, unknown>): MemorySearchResult {
    const source = { conversationId: "c", sessionId: "s", timestamp: "2026-04-01T00:00:00.000Z" };
    const body: Record<string, unknown> = { version: "conversation-fact/v1", subjectId: JSON.stringify(["c", "participant", "alice"]), subject: "Alice",
      relation: "state:drink", object: "tea", event: false, negated: false, assertionStatus: "asserted", participants: [{ id: "alice", name: "Alice" }],
      sourceRecordIds, sourceTurnIds: [], sourceSpans: [] };
    const base = buildConversationFactValidity("semantic", body, source)!;
    const validity = conversationFactValidityJson(close ? { ...base, validTo: "2026-05-01T00:00:00.000Z", supersededBy: "later", closureReason: "update" } : base);
    return { record: record(id, { kind: "semantic", metadata: { source, fact: { ...body, validity } } }), score: 1, ...(signals === undefined ? {} : { signals }) };
  }

  it("a fact with closed validity (supersededBy) is not folded and credits nothing", async () => {
    // Control: the same fact, open, folds into its source.
    const open = await fuse([raw("r1"), raw("r2"), validityFact("f1", ["r2"])]);
    expect(ids(open)).toEqual(["r2", "r1"]);
    const rows = [raw("r1"), raw("r2"), validityFact("f1", ["r2"], true)];
    const out = await fuse(rows);
    expect(ids(out)).toEqual(["r1", "r2", "f1"]);
    expect(factIdsOf(out, "r2")).toBeUndefined();
  });

  it("a fact carrying signals.supersessionDemotion is not folded and credits nothing", async () => {
    const rows = [raw("r1"), raw("r2"), validityFact("f1", ["r2"], false, { supersessionDemotion: { factor: 0.5, originalScore: 1 } })];
    const out = await fuse(rows);
    expect(ids(out)).toEqual(["r1", "r2", "f1"]);
    expect(factIdsOf(out, "r2")).toBeUndefined();
    // The plain fixture fact with the same signal is also kept.
    const plain = [raw("r1"), raw("r2"), { ...fact("f2", ["r2"]), signals: { supersessionDemotion: { factor: 0.5, originalScore: 1 } } }];
    expect(ids(await fuse(plain))).toEqual(["r1", "r2", "f2"]);
  });
});
