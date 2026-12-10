import { describe, expect, it } from "vitest";

import {
  DEFAULT_MEMORY_LEXICAL_LEG,
  resolveStoreLexicalRecall
} from "./memory-lexical-default.js";
import { BM25_B, BM25_K1 } from "./lexical/index.js";
import { DEFAULT_LEXICAL_WEIGHT } from "./memory-lexical-recall.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * The BM25 leg's DEFAULT — the policy, not the mechanism.
 *
 * `bm25.ts` and `memory-lexical-recall.ts` already have suites for the scorer and the seam. What was
 * untested until this file is the thing that actually decided the product's ranking: whether a store
 * that says nothing gets the leg.
 *
 * The default is OFF. It was ON for one day, and the full-denominator run on the SHIPPING arm
 * (real Vertex embedder, LoCoMo n=1527, the grader cognee is scored by) reversed the decision:
 * `-0.0171` recall_all@10, and the two subgroups that decide the cognee comparison — multi-hop
 * (0.1439 -> 0.1295 against cognee's 0.1367) and open-domain (0.3034 -> 0.2809 against cognee's
 * 0.2921) — flip from wins to losses. On the no-embedder arm it also costs held-out `graph-join`
 * 2 of 2 -> 1 of 2. See `memory-lexical-default.ts` for the full table.
 *
 * Both settings are pinned below, so flipping the constant back cannot be done without a test
 * telling the person doing it what it costs.
 */
describe("memory lexical default leg", () => {
  it("is OFF, and the constant is the one place that says so", () => {
    expect(DEFAULT_MEMORY_LEXICAL_LEG).toBe(false);
  });

  it("resolveStoreLexicalRecall is total over the four inputs", () => {
    // Explicitly off — both spellings. This is the pre-default arm and it must stay reachable.
    expect(resolveStoreLexicalRecall(null)).toBeUndefined();
    expect(resolveStoreLexicalRecall(false)).toBeUndefined();
    // Explicitly on.
    expect(resolveStoreLexicalRecall(true)).toBeDefined();
    // An options object wins over the default and carries its tuning through.
    const tuned = resolveStoreLexicalRecall({ weight: 9 });
    expect(tuned?.weight).toBe(9);
    // Absent — the product path, the whole point of this module. Resolved FROM the constant rather
    // than spelled, so this assertion follows the policy instead of having to be edited beside it.
    expect(resolveStoreLexicalRecall(undefined) === undefined).toBe(!DEFAULT_MEMORY_LEXICAL_LEG);
  });

  it("an opted-in index is the standard Okapi one, not a differently-tuned twin", () => {
    // A leg that quietly picked other parameters would make every published BM25 number describe an
    // arm no caller reaches. These are the parameters every measurement in the program was taken at.
    const explicit = resolveStoreLexicalRecall(true);
    expect(explicit?.weight).toBeUndefined(); // ⇒ DEFAULT_LEXICAL_WEIGHT applies at scoring time
    expect(DEFAULT_LEXICAL_WEIGHT).toBe(4);
    expect([BM25_K1, BM25_B]).toEqual([1.2, 0.75]);
  });

  it("a store that asks for nothing does NOT rank with BM25, and `true` does — in memory and on disk", async () => {
    // The observable difference: `bm25Score` appears in the diagnostics only when the leg ran.
    const ranWithBm25 = async (store: InMemoryMemoryStore | FileMemoryStore): Promise<boolean> => {
      await store.put({
        scope: "workspace",
        workspaceId: "ws",
        kind: "semantic",
        content: "the net-45 payment terms were agreed with the vendor",
        tags: [],
        importance: 0.5
      });
      const hits = await store.search({
        text: "net-45 payment terms",
        scopes: ["workspace"],
        workspaceId: "ws",
        retrieval: { mode: "hybrid", includeDiagnostics: true }
      });
      return hits.some((hit) => hit.signals?.bm25Score !== undefined);
    };

    // The product path follows the constant. Both spellings of "off" agree with it, and `true` is
    // pinned ON in the same assertion block so the leg cannot rot while it is defaulted off.
    expect(await ranWithBm25(new InMemoryMemoryStore())).toBe(DEFAULT_MEMORY_LEXICAL_LEG);
    expect(await ranWithBm25(new InMemoryMemoryStore({ lexical: true }))).toBe(true);
    expect(await ranWithBm25(new InMemoryMemoryStore({ lexical: null }))).toBe(false);
    expect(await ranWithBm25(new InMemoryMemoryStore({ lexical: false }))).toBe(false);

    const dir = await mkdtemp(path.join(tmpdir(), "omega-lexical-default-"));
    try {
      expect(await ranWithBm25(new FileMemoryStore(path.join(dir, "a.json")))).toBe(DEFAULT_MEMORY_LEXICAL_LEG);
      expect(await ranWithBm25(new FileMemoryStore(path.join(dir, "b.json"), { lexical: true }))).toBe(true);
      expect(await ranWithBm25(new FileMemoryStore(path.join(dir, "c.json"), { lexical: null }))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the leg is RANK-ONLY: the admitted id set is identical with it on and off", async () => {
    // The governance property, asserted in-tree rather than only in the sweep. BM25 scores the
    // ADMITTED set and derives N/df/avgdl from it alone, so it can permute an order; it can never
    // widen one. A default that could widen admission would be a tenancy change wearing a ranking
    // change's clothes.
    const admitted = async (store: InMemoryMemoryStore): Promise<Set<string>> => {
      await store.put({
        scope: "workspace",
        workspaceId: "tenant-a",
        kind: "semantic",
        content: "the net-45 payment terms were agreed with the vendor",
        tags: [],
        importance: 0.5
      });
      await store.put({
        scope: "workspace",
        workspaceId: "tenant-b",
        kind: "semantic",
        content: "the net-45 payment terms were agreed with the vendor",
        tags: [],
        importance: 0.5
      });
      const hits = await store.search({
        text: "net-45 payment terms",
        scopes: ["workspace"],
        workspaceId: "tenant-a"
      });
      return new Set(hits.map((hit) => hit.record.workspaceId ?? ""));
    };

    expect(await admitted(new InMemoryMemoryStore())).toEqual(new Set(["tenant-a"]));
    expect(await admitted(new InMemoryMemoryStore({ lexical: true }))).toEqual(new Set(["tenant-a"]));
    expect(await admitted(new InMemoryMemoryStore({ lexical: null }))).toEqual(new Set(["tenant-a"]));
  });

  it("exact mode stays literal even with the leg explicitly on", async () => {
    // `mode: "exact"` bypasses every additive leg. If the leg changed that, a literal lookup would
    // start returning rarity-ranked near-misses — a behaviour change no caller asked for. Asserted
    // with the leg switched ON, which is the only configuration where the bypass can be observed.
    const store = new InMemoryMemoryStore({ lexical: true });
    await store.put({
      scope: "workspace",
      workspaceId: "ws",
      kind: "semantic",
      content: "the net-45 payment terms were agreed with the vendor",
      tags: [],
      importance: 0.5
    });
    const hits = await store.search({
      text: "net-45 payment terms",
      scopes: ["workspace"],
      workspaceId: "ws",
      retrieval: { mode: "exact", includeDiagnostics: true }
    });
    expect(hits.every((hit) => hit.signals?.bm25Score === undefined)).toBe(true);
  });
});
