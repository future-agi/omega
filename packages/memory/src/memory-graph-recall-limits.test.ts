import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryScope } from "./types.js";

/** Graph recall at its limits: hop depth, cycles, and a hub entity. Hits are always a subset of the admitted set. */
const TENANT = "ws-limits";
const put = (content: string, workspaceId = TENANT) => ({
  scope: "workspace" as MemoryScope, kind: "semantic" as const, content, tags: [] as string[], importance: 0.5, workspaceId
});
const ask = (text: string, workspaceId = TENANT): MemoryQuery => ({ text, scopes: ["workspace"], limit: 20, workspaceId });
const FILLER = Array.from({ length: 12 }, (_, i) => `Barometric reading number ${i} was logged hourly.`);

async function chain(options: { depth?: number }): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore({ graph: { ...options } });
  for (const line of [
    "Alpha Node feeds Beta Node.",
    "Beta Node feeds Gamma Node.",
    "Gamma Node feeds Delta Node.",
    "Delta Node feeds Epsilon Node.",
    ...FILLER
  ]) await store.put(put(line));
  return store;
}
const contents = async (s: InMemoryMemoryStore, q: string) => (await s.search(ask(q))).map((h) => h.record.content);

describe("graph recall depth", () => {
  const LINKS = ["Alpha Node feeds Beta Node.", "Beta Node feeds Gamma Node.", "Gamma Node feeds Delta Node.", "Delta Node feeds Epsilon Node."];
  const reached = async (depth: number) => {
    const hits = await (await chain({ depth })).search(ask("what does Alpha Node feed?"));
    return new Map(hits.filter((h) => h.signals?.graphHops !== undefined).map((h) => [h.record.content, h.signals!.graphHops!] as const));
  };

  it("a record sits at hop = its distance from the seed, and the walk stops exactly at the depth", async () => {
    for (const depth of [1, 2, 3, 4, 8]) {
      const got = await reached(depth);
      const expected = LINKS.slice(0, Math.min(depth, LINKS.length - 1) + 1);
      expect([...got.keys()].sort()).toEqual([...expected].sort());
      expected.forEach((line, hop) => expect(got.get(line)).toBe(hop));
    }
  });

  it("no filler record is ever pulled in by the walk", async () => {
    const got = await reached(8);
    for (const line of FILLER) expect(got.has(line)).toBe(false);
  });

  it("never returns a record outside the stored set, and never duplicates one", async () => {
    const store = await chain({ depth: 6 });
    const hits = await store.search(ask("Alpha Node"));
    const ids = hits.map((h) => h.record.id);
    expect(new Set(ids).size).toBe(ids.length);
    const all = new Set((await store.list()).map((r) => r.id));
    for (const id of ids) expect(all.has(id)).toBe(true);
  });
});

describe("graph recall on a cycle", () => {
  it("terminates on a ring of entities and returns each ring record once, at any depth", async () => {
    for (const depth of [1, 2, 3, 10, 50]) {
      const store = new InMemoryMemoryStore({ graph: { depth } });
      for (const line of ["Red Gate feeds Green Gate.", "Green Gate feeds Blue Gate.", "Blue Gate feeds Red Gate.", ...FILLER]) await store.put(put(line));
      const hits = (await store.search(ask("Red Gate"))).map((h) => h.record.content);
      expect(new Set(hits).size).toBe(hits.length);
      for (const line of ["Red Gate feeds Green Gate.", "Green Gate feeds Blue Gate.", "Blue Gate feeds Red Gate."]) expect(hits).toContain(line);
    }
  });

  it("a self-referential record does not loop", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    await store.put(put("Orion Core depends on Orion Core."));
    await store.put(put("Orion Core powers Lyra Bus."));
    for (const line of FILLER) await store.put(put(line));
    const hits = await store.search(ask("Orion Core"));
    expect(hits.length).toBeGreaterThanOrEqual(2);
  });
});

describe("graph recall boundaries", () => {
  it("a query that names no known entity, an empty query and a whitespace query add no graph signal and do not throw", async () => {
    const store = await chain({ depth: 3 });
    expect((await store.search(ask("zzz qqq"))).every((h) => h.signals?.graph === undefined || h.signals.graph === 0)).toBe(true);
    await expect(store.search(ask(""))).resolves.toBeDefined();
    await expect(store.search(ask("   "))).resolves.toBeDefined();
  });

  it("a hub entity named by most of the corpus does not lift the whole corpus", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    for (let i = 0; i < 20; i += 1) await store.put(put(`Hub Service handles request ${i}.`));
    await store.put(put("Quartz Engine is unrelated."));
    const hits = await store.search({ ...ask("Hub Service"), retrieval: { mode: "hybrid", includeDiagnostics: true } });
    const withGraph = hits.filter((h) => (h.signals?.graph ?? 0) > 0);
    expect(withGraph.length).toBeLessThan(20);
  });

  it("another workspace's chain is invisible even when the entity names collide", async () => {
    const store = new InMemoryMemoryStore({ graph: { depth: 4 } });
    for (const line of ["Alpha Node feeds Beta Node.", "Beta Node feeds Secret Vault."]) await store.put(put(line, "ws-other"));
    for (const line of ["Alpha Node feeds Beta Node.", ...FILLER]) await store.put(put(line));
    const hits = (await store.search(ask("Alpha Node"))).map((h) => h.record.content);
    expect(hits.join("|")).not.toContain("Secret Vault");
  });
});
