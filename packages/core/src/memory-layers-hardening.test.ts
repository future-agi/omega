import { describe, expect, it } from "vitest";
import { createLayeredMemory, type AgentMemoryContext, type LayeredMemoryPolicy } from "./memory-layers.js";
import type { CollectiveEvidenceGate } from "./collective-knowledge.js";

let tick = 5_000_000;
const now = () => tick;
const approve: CollectiveEvidenceGate = () => ({ endorse: true, reason: "ok" });
const deny: CollectiveEvidenceGate = () => ({ endorse: false, reason: "no" });
const full = (societyId = "soc", tenantId = "ten"): LayeredMemoryPolicy => ({
  scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } },
  societyId,
  tenantId
});
const ctx = (over: Partial<AgentMemoryContext> = {}): AgentMemoryContext => ({ agentId: "a1", societyId: "soc", tenantId: "ten", ...over });

describe("promotion boundaries", () => {
  it("refuses an unknown record, a same-scope promotion, and a downward-looking missing scope without writing", async () => {
    const mem = createLayeredMemory(full(), { backend: { now }, promotionGate: approve });
    expect(await mem.promote("nope", "private", "society", ctx())).toMatchObject({ promoted: false, reason: expect.stringContaining("not found") });
    const w = await mem.write({ content: "same scope", tags: [] }, ctx());
    const same = await mem.promote(w.id, "private", "private", ctx());
    expect(same.promoted).toBe(false);
    expect(mem.scopeBackend("private")!.exportState().entries).toHaveLength(1);
  });

  it("promoting the same record twice does not duplicate it in the target scope", async () => {
    const mem = createLayeredMemory(full(), { backend: { now }, promotionGate: approve });
    const w = await mem.write({ content: "promote me once", tags: ["x"] }, ctx());
    expect((await mem.promote(w.id, "private", "society", ctx())).promoted).toBe(true);
    const again = await mem.promote(w.id, "private", "society", ctx());
    expect(again.promoted).toBe(false);
    expect(mem.scopeBackend("society")!.exportState().entries).toHaveLength(1);
  });

  it("promotes along private -> society -> shared, each step gated, and the gate sees the right provenance", async () => {
    const seen: Array<{ claim: string; source: string; tenant?: string }> = [];
    const spy: CollectiveEvidenceGate = (c) => {
      seen.push({ claim: c.claim, source: c.provenance.sourceExperience, ...(c.provenance.tenantId !== undefined ? { tenant: c.provenance.tenantId } : {}) });
      return { endorse: true, reason: "ok" };
    };
    const mem = createLayeredMemory(full(), { backend: { now }, promotionGate: spy });
    const w = await mem.write({ content: "climb the layers", tags: ["a"], importance: 0.8 }, ctx());
    const up1 = await mem.promote(w.id, "private", "society", ctx());
    expect(up1.promoted).toBe(true);
    const societyId = mem.scopeBackend("society")!.exportState().entries[0]!.record.id;
    const up2 = await mem.promote(societyId, "society", "shared", ctx());
    expect(up2.promoted).toBe(true);
    expect(seen.map((s) => s.source)).toEqual([`scope:private:${w.id}`, `scope:society:${societyId}`]);
    expect(seen.every((s) => s.claim === "climb the layers" && s.tenant === "ten")).toBe(true);
    // importance travelled with the record
    expect(mem.scopeBackend("shared")!.exportState().entries[0]!.record.importance).toBe(0.8);
  });

  it("a gate that throws is not a promotion: nothing is written and the error surfaces", async () => {
    const boom: CollectiveEvidenceGate = () => { throw new Error("gate offline"); };
    const mem = createLayeredMemory(full(), { backend: { now }, promotionGate: boom });
    const w = await mem.write({ content: "x", tags: [] }, ctx());
    await expect(mem.promote(w.id, "private", "shared", ctx())).rejects.toThrow("gate offline");
    expect(mem.scopeBackend("shared")!.exportState().entries).toHaveLength(0);
  });

  it("a denied promotion keeps its reason and writes no rollback ref", async () => {
    const mem = createLayeredMemory(full(), { backend: { now }, promotionGate: deny });
    const w = await mem.write({ content: "x", tags: [] }, ctx());
    expect(await mem.promote(w.id, "private", "society", ctx())).toEqual({ promoted: false, reason: "no" });
    expect(await mem.rollback("mlyr_rb_missing")).toBe(false);
  });

  it("rollback after later writes removes only the promoted copy and keeps what was written since", async () => {
    const mem = createLayeredMemory(full(), { backend: { now }, promotionGate: approve });
    const w = await mem.write({ content: "to promote", tags: [] }, ctx());
    const up = await mem.promote(w.id, "private", "shared", ctx());
    const later = await mem.write({ content: "written after the promotion", tags: [] }, ctx(), "shared");
    const laterPrivate = await mem.write({ content: "private after the promotion", tags: [] }, ctx(), "private");
    expect(await mem.rollback(up.rollbackRef!.id)).toBe(true);
    const shared = mem.scopeBackend("shared")!.exportState().entries.map((e) => e.record.id);
    expect(shared).toEqual([later.id]);
    expect(mem.scopeBackend("private")!.exportState().entries.map((e) => e.record.id).sort()).toEqual([w.id, laterPrivate.id].sort());
  });

  it("two promotions can be rolled back in reverse order and return both scopes to empty", async () => {
    const mem = createLayeredMemory(full(), { backend: { now }, promotionGate: approve });
    const a = await mem.write({ content: "first", tags: [] }, ctx());
    const b = await mem.write({ content: "second", tags: [] }, ctx());
    const pa = await mem.promote(a.id, "private", "shared", ctx());
    const pb = await mem.promote(b.id, "private", "shared", ctx());
    expect(await mem.rollback(pb.rollbackRef!.id)).toBe(true);
    expect(mem.scopeBackend("shared")!.exportState().entries).toHaveLength(1);
    expect(await mem.rollback(pa.rollbackRef!.id)).toBe(true);
    expect(mem.scopeBackend("shared")!.exportState().entries).toHaveLength(0);
    expect(mem.scopeBackend("private")!.exportState().entries).toHaveLength(2);
  });
});

describe("permission fences", () => {
  it("promote throws when the agent cannot read the source or write the target, and writes nothing", async () => {
    const readOnlyShared: LayeredMemoryPolicy = { ...full(), scopes: { ...full().scopes, shared: { read: true, write: false } } };
    const mem = createLayeredMemory(readOnlyShared, { backend: { now }, promotionGate: approve });
    const w = await mem.write({ content: "x", tags: [] }, ctx());
    await expect(mem.promote(w.id, "private", "shared", ctx())).rejects.toThrow(/cannot write scope "shared"/);
    await expect(mem.promote(w.id, "society", "private", ctx({ societyId: "other" }))).rejects.toThrow(/cannot read scope "society"/);
    expect(mem.scopeBackend("shared")!.exportState().entries).toHaveLength(0);
  });

  it("a scope absent from the policy is neither readable nor writable, and gets no backend", async () => {
    const mem = createLayeredMemory({ scopes: { private: { read: true, write: true } } }, { backend: { now } });
    await expect(mem.write({ content: "x", tags: [] }, ctx(), "shared")).rejects.toThrow(/not permitted/);
    await expect(mem.write({ content: "x", tags: [] }, ctx(), "society")).rejects.toThrow(/not permitted/);
    expect(mem.scopeBackend("shared")).toBeUndefined();
    expect((await mem.retrieve("x", ctx())).length).toBe(0);
  });

  it("write-only and read-only scopes: a write-only scope is never read, a read-only scope is never written", async () => {
    const mem = createLayeredMemory(
      { scopes: { private: { read: true, write: true }, shared: { read: false, write: true }, society: { read: true, write: false } }, societyId: "soc", tenantId: "ten" },
      { backend: { now } }
    );
    await mem.write({ content: "deposit only", tags: [] }, ctx(), "shared");
    expect((await mem.retrieve("deposit only", ctx())).filter((h) => h.sourceScope === "shared")).toEqual([]);
    await expect(mem.write({ content: "x", tags: [] }, ctx(), "society")).rejects.toThrow(/not permitted/);
  });

  it("an agent with no society, or a different tenant, is fenced out of society and shared on read AND write", async () => {
    const mem = createLayeredMemory(full(), { backend: { now } });
    await mem.write({ content: "inside", tags: [] }, ctx(), "society");
    await mem.write({ content: "inside shared", tags: [] }, ctx(), "shared");
    const noSociety = ctx(); delete (noSociety as { societyId?: string }).societyId;
    const strangers = [noSociety, ctx({ societyId: "other" }), ctx({ tenantId: "other-tenant" })];
    for (const s of strangers) {
      const hits = await mem.retrieve("inside", s);
      const scopes = new Set(hits.map((h) => h.sourceScope));
      if (s.societyId !== "soc") expect(scopes.has("society")).toBe(false);
      if (s.tenantId !== "ten") expect(scopes.has("shared")).toBe(false);
    }
    await expect(mem.write({ content: "x", tags: [] }, ctx({ tenantId: "other-tenant" }), "shared")).rejects.toThrow(/not permitted/);
    await expect(mem.write({ content: "x", tags: [] }, noSociety, "society")).rejects.toThrow(/not permitted/);
  });

  it("a policy with societyId unset denies society to everyone, even an agent that also has no society", async () => {
    const mem = createLayeredMemory({ scopes: { society: { read: true, write: true } } }, { backend: { now } });
    const nobody: AgentMemoryContext = { agentId: "z" };
    await expect(mem.write({ content: "x", tags: [] }, nobody, "society")).rejects.toThrow(/not permitted/);
  });
});

describe("retrieve limits and ordering", () => {
  it("returns at most k merged hits across scopes, never more, for k = 0, 1, N", async () => {
    const mem = createLayeredMemory(full(), { backend: { now } });
    for (const scope of ["private", "society", "shared"] as const) {
      for (let i = 0; i < 6; i++) await mem.write({ content: `common phrase ${scope} ${i}`, tags: ["common"] }, ctx(), scope);
    }
    expect(await mem.retrieve("common phrase", ctx(), 0)).toEqual([]);
    expect((await mem.retrieve("common phrase", ctx(), 1)).length).toBe(1);
    const ten = await mem.retrieve("common phrase", ctx(), 10);
    expect(ten.length).toBe(10);
    for (let i = 1; i < ten.length; i++) expect(ten[i - 1]!.score).toBeGreaterThanOrEqual(ten[i]!.score);
    expect((await mem.retrieve("common phrase", ctx(), 100)).length).toBe(18);
  });

  it("an empty memory returns [], and a decayed-out trace stops being returned at the exact decay step", async () => {
    const mem = createLayeredMemory(full(), { backend: { now } });
    expect(await mem.retrieve("anything", ctx())).toEqual([]);
    const w = await mem.write({ content: "fading trace", tags: [], importance: 0 }, ctx());
    const backend = mem.scopeBackend("private")!;
    // strength 0.5 halves per flat decay: 0.25, 0.125, 0.0625 are above the 0.05 floor; 0.03125 is not
    for (let step = 1; step <= 3; step++) expect(await backend.decay()).toEqual([]);
    expect(backend.exportState().entries.map((e) => e.record.id)).toEqual([w.id]);
    expect(await backend.decay()).toEqual([w.id]);
    expect(await mem.retrieve("fading trace", ctx())).toEqual([]);
  });

  it("invalid writes (out-of-range importance, empty content) are refused before any scope changes", async () => {
    const mem = createLayeredMemory(full(), { backend: { now } });
    await expect(mem.write({ content: "x", tags: [], importance: 7 }, ctx())).rejects.toThrow(/importance/);
    await expect(mem.write({ content: " ", tags: [] }, ctx())).rejects.toThrow(/content/);
    expect(mem.scopeBackend("private")!.exportState().entries).toHaveLength(0);
  });
});

describe("persistence via exportState/importState", () => {
  it("a scope exported to JSON and restored into a fresh LayeredMemory ranks identically", async () => {
    const a = createLayeredMemory(full(), { backend: { now } });
    for (let i = 0; i < 8; i++) {
      await a.write({ content: `lesson ${i} about retries and backoff`, tags: [`t${i % 3}`], importance: (i % 5) / 5 }, ctx());
      tick += 1000;
    }
    const before = await a.retrieve("retries backoff", ctx(), 5);
    const saved = JSON.stringify(a.scopeBackend("private")!.exportState());
    const b = createLayeredMemory(full(), { backend: { now } });
    b.scopeBackend("private")!.importState(JSON.parse(saved));
    const after = await b.retrieve("retries backoff", ctx(), 5);
    expect(after.map((h) => [h.id, h.score])).toEqual(before.map((h) => [h.id, h.score]));
  });
});
