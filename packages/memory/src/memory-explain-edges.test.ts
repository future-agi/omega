import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { createExplainableMemoryStore, explainMemoryRecall } from "./memory-explain.js";
import type { MemoryQuery } from "./types.js";

const base = { tags: [] as string[], importance: 0.5 };
const EXPIRED = { expiresAt: "2000-01-01T00:00:00.000Z" };

describe("explain at its edges", () => {
  it("an empty store explains an empty recall without throwing", async () => {
    const e = await explainMemoryRecall(new InMemoryMemoryStore(), { text: "anything", scopes: ["workspace"], workspaceId: "acme" });
    expect(e).toMatchObject({ storeRecordCount: 0, admittedCount: 0, withheld: [], surfaced: [], unattributedCount: 0, arithmeticReconciled: true });
  });

  it("maxWithheld caps the itemized list but never the aggregate counts", async () => {
    const store = new InMemoryMemoryStore();
    for (let i = 0; i < 9; i += 1) await store.put({ scope: "workspace", workspaceId: "acme", content: `old note ${i}`, ...base, metadata: EXPIRED });
    await store.put({ scope: "workspace", workspaceId: "acme", content: "live note", ...base });
    const e = await explainMemoryRecall(store, { text: "note", scopes: ["workspace"], workspaceId: "acme" }, { maxWithheld: 3 });
    expect(e.withheld).toHaveLength(3);
    expect(e.withheldByGate.expired).toBe(9);
    expect(e.admittedCount).toBe(1);
  });

  it("maxWithheld 0 itemizes nothing and still counts", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "workspace", workspaceId: "acme", content: "old note", ...base, metadata: EXPIRED });
    const e = await explainMemoryRecall(store, { text: "note", scopes: ["workspace"], workspaceId: "acme" }, { maxWithheld: 0 });
    expect(e.withheld).toEqual([]);
    expect(e.withheldByGate.expired).toBe(1);
  });

  it("a session-scoped record of another owner is not itemized for a different owner", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "session", sessionId: "s1", ownerId: "ada", content: "ADA-PRIVATE-NOTE", ...base });
    await store.put({ scope: "session", sessionId: "s1", ownerId: "bob", content: "bob note", ...base });
    const e = await explainMemoryRecall(store, { text: "note", scopes: ["session"], sessionId: "s1", ownerId: "bob" });
    expect(JSON.stringify(e)).not.toContain("ADA-PRIVATE-NOTE");
    expect(e.storeRecordCount).toBe(1);
    expect(e.surfaced.map((s) => s.content)).toEqual(["bob note"]);
  });

  it("a query carrying no tenant id sees none of the tenant-scoped records and itemizes none", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "workspace", workspaceId: "acme", content: "acme secret roadmap", ...base });
    const e = await explainMemoryRecall(store, { text: "roadmap", scopes: ["workspace"] });
    expect(e.surfaced).toEqual([]);
    expect(e.withheld).toEqual([]);
    expect(JSON.stringify(e)).not.toContain("acme secret");
  });

  it("an org-mismatched record is withheld by count only", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "workspace", workspaceId: "w", orgId: "org-a", content: "org a doc", ...base });
    await store.put({ scope: "workspace", workspaceId: "w", orgId: "org-b", content: "ORG-B-DOC", ...base });
    const e = await explainMemoryRecall(store, { text: "doc", scopes: ["workspace"], workspaceId: "w", orgId: "org-a" });
    expect(JSON.stringify(e)).not.toContain("ORG-B-DOC");
    expect(e.surfaced.map((s) => s.content)).toEqual(["org a doc"]);
  });

  it("explain does not mutate the store or the caller's query", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope: "workspace", workspaceId: "acme", content: "alpha beta", ...base });
    const query: MemoryQuery = { text: "alpha", scopes: ["workspace"], workspaceId: "acme" };
    const frozen = JSON.stringify(query);
    const before = JSON.stringify((await store.list()).map((r) => [r.id, r.content, r.updatedAt]));
    await explainMemoryRecall(store, query);
    expect(JSON.stringify(query)).toBe(frozen);
    expect(JSON.stringify((await store.list()).map((r) => [r.id, r.content, r.updatedAt]))).toBe(before);
  });

  it("the injected clock is used, and a throwing clock surfaces rather than being swallowed", async () => {
    const store = new InMemoryMemoryStore();
    const e = await explainMemoryRecall(store, { text: "x", scopes: ["workspace"], workspaceId: "w" }, { now: () => "2030-01-01T00:00:00.000Z" });
    expect(e.explainedAt).toBe("2030-01-01T00:00:00.000Z");
    await expect(explainMemoryRecall(store, { text: "x", scopes: ["workspace"], workspaceId: "w" }, { now: () => { throw new Error("clock"); } })).rejects.toThrow("clock");
  });

  it("a deleted record is no longer explained as surfaced", async () => {
    const store = createExplainableMemoryStore(new InMemoryMemoryStore());
    const rec = await store.put({ scope: "workspace", workspaceId: "w", content: "ephemeral fact", ...base });
    expect((await store.explain({ text: "ephemeral", scopes: ["workspace"], workspaceId: "w" })).surfaced).toHaveLength(1);
    await store.delete(rec.id);
    const after = await store.explain({ text: "ephemeral", scopes: ["workspace"], workspaceId: "w" });
    expect(after.surfaced).toEqual([]);
    expect(after.storeRecordCount).toBe(0);
  });

  it("surfaced ranks are 1-based, contiguous, and in descending score order", async () => {
    const store = new InMemoryMemoryStore();
    for (const c of ["red apple pie", "red apple", "red", "green pear"]) await store.put({ scope: "workspace", workspaceId: "w", content: c, ...base });
    const e = await explainMemoryRecall(store, { text: "red apple pie", scopes: ["workspace"], workspaceId: "w" });
    expect(e.surfaced.map((s) => s.rank)).toEqual(e.surfaced.map((_, i) => i + 1));
    for (let i = 1; i < e.surfaced.length; i += 1) expect(e.surfaced[i - 1]!.score).toBeGreaterThanOrEqual(e.surfaced[i]!.score);
    expect(e.arithmeticReconciled).toBe(true);
  });

  it.each([
    ["workspace", { workspaceId: "w" }],
    ["agent", { agentId: "a" }],
    ["session", { sessionId: "s" }]
  ] as const)("two organizations reusing one %s id never see each other's records, in search or in the verdict", async (scope, ids) => {
    const store = new InMemoryMemoryStore();
    await store.put({ scope, ...ids, orgId: "org-a", content: "alpha ledger", ...base });
    await store.put({ scope, ...ids, orgId: "org-b", content: "BETA-LEDGER", ...base });
    const q: MemoryQuery = { text: "ledger", scopes: [scope], ...ids, orgId: "org-a" };
    expect((await store.search(q)).map((r) => r.record.content)).toEqual(["alpha ledger"]);
    const e = await explainMemoryRecall(store, q);
    expect(e.surfaced.map((x) => x.content)).toEqual(["alpha ledger"]);
    expect(JSON.stringify(e)).not.toContain("BETA-LEDGER");
  });
});
