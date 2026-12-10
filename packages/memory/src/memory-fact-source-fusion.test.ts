import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { explainMemoryRecall } from "./memory-explain.js";
import { FileMemoryStore, InMemoryMemoryStore, type MemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

// retrieval.factSourceFusion: an opt-in recall stage that credits a conversation fact's hit to its present source
// turn (two-leg RRF: the shipped order as the raw leg, fact hits projected onto source ids as the fact leg) and
// folds the fact into that turn. Off, and in every composition it does not support, results equal the flag absent.

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);

function turn(content: string, turnIndex: number, extra: Partial<MemoryRecord> = {}): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { scope: "workspace", workspaceId: "w", kind: "episodic", content, tags: [], importance: 0, ...extra,
    metadata: { source: { conversationId: "conversation", sessionId: "source-a", turnIndex, turnId: `source-a-${turnIndex}`,
      speaker: "Ada", timestamp: "2023-10-04T12:00:00Z" }, ...(extra.metadata ?? {}) } };
}
function fact(content: string, sourceRecordIds: string[], extra: Partial<MemoryRecord> = {}): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { scope: "workspace", workspaceId: "w", kind: "semantic", content, tags: [], importance: 0, ...extra,
    metadata: { fact: { version: "conversation-fact/v1", subjectId: "person:ada", assertionStatus: "asserted",
      sourceRecordIds, sourceTurnIds: [], sourceSpans: [] }, ...(extra.metadata ?? {}) } };
}
const BASE_POLICY: MemoryRetrievalPolicy = { strategy: "off", mode: "keyword" };
function query(retrieval: MemoryRetrievalPolicy = {}, text = "museum pottery workshop", limit = 4): MemoryQuery {
  return { text, scopes: ["workspace"], workspaceId: "w", limit, now: "2026-01-01T00:00:00Z", retrieval: { ...BASE_POLICY, ...retrieval } };
}
const ON: MemoryRetrievalPolicy = { factSourceFusion: true };

for (const backend of ["memory", "file"] as const) {
  describe(`${backend}: retrieval.factSourceFusion`, () => {
    async function store(): Promise<MemoryStore> {
      const options = { embedder: null, lexical: false, graph: false } as const;
      if (backend === "memory") return new InMemoryMemoryStore(options);
      const dir = await mkdtemp(path.join(tmpdir(), "memory-fact-source-fusion-"));
      dirs.push(dir);
      return new FileMemoryStore(path.join(dir, "records.json"), options);
    }
    /** Noise turns that match every query word, source turns that match one, and one fact per source turn. */
    async function seeded(s: MemoryStore) {
      const noise: MemoryRecord[] = [];
      for (let i = 0; i < 4; i += 1) noise.push(await s.put(turn(`museum pottery workshop museum pottery workshop note ${i}`, i)));
      const sources: MemoryRecord[] = [];
      for (let i = 0; i < 3; i += 1) sources.push(await s.put(turn(`I went to the museum on day ${i}.`, 10 + i)));
      const facts: MemoryRecord[] = [];
      for (let i = 0; i < 3; i += 1) facts.push(await s.put(fact(`Ada attended a museum pottery workshop on day ${i}.`, [sources[i]!.id])));
      return { noise, sources, facts };
    }
    const search = async (s: MemoryStore, retrieval: MemoryRetrievalPolicy, text?: string, limit?: number) =>
      s.search(query(retrieval, text, limit));

    it("OFF: search results are byte-identical to the flag absent", async () => {
      const s = await store();
      await seeded(s);
      const absent = await search(s, {});
      expect(absent.length).toBeGreaterThan(0);
      for (const off of [{ factSourceFusion: false }, { factSourceFusion: undefined as unknown as boolean }, { factSourceFusion: "true" as unknown as boolean }] as MemoryRetrievalPolicy[]) {
        const rows = await search(s, off);
        expect(rows).toEqual(absent);
        expect(JSON.stringify(rows)).toBe(JSON.stringify(absent));
      }
    });

    it("prototype-polluted factSourceFusion stays OFF", async () => {
      const s = await store();
      await seeded(s);
      const absent = await search(s, {});
      Object.defineProperty(Object.prototype, "factSourceFusion", { value: true, configurable: true, writable: true, enumerable: false });
      try {
        const rows = await search(s, {});
        expect(JSON.stringify(rows)).toBe(JSON.stringify(absent));
      } finally {
        delete (Object.prototype as Record<string, unknown>)["factSourceFusion"];
      }
    });

    it("accessor factSourceFusion is never invoked and stays OFF", async () => {
      const s = await store();
      await seeded(s);
      const absent = await search(s, {});
      let invoked = 0;
      const retrieval = Object.defineProperty({ ...BASE_POLICY }, "factSourceFusion", {
        enumerable: false, configurable: true, get() { invoked += 1; return true; } }) as MemoryRetrievalPolicy;
      const rows = await s.search({ ...query(), retrieval });
      expect(JSON.stringify(rows)).toBe(JSON.stringify(absent));
      expect(invoked).toBe(0);
    });

    it("non-enumerable own true turns the arm on", async () => {
      const s = await store();
      await seeded(s);
      const on = await search(s, ON);
      const retrieval = Object.defineProperty({ ...BASE_POLICY }, "factSourceFusion", { value: true, enumerable: false }) as MemoryRetrievalPolicy;
      const hidden = await s.search({ ...query(), retrieval });
      expect(ids(hidden)).toEqual(ids(on));
      expect(ids(hidden)).not.toEqual(ids(await search(s, {})));
    });

    it("ON: top-k holds more distinct source turns than OFF on a raw+fact store", async () => {
      const s = await store();
      const { sources, facts } = await seeded(s);
      const sourceIds = new Set(sources.map((record) => record.id));
      const factIds = new Set(facts.map((record) => record.id));
      const off = await search(s, {});
      const on = await search(s, ON);
      const sourceTurns = (rows: readonly MemorySearchResult[]) => ids(rows).filter((id) => sourceIds.has(id)).length;
      expect(sourceTurns(on)).toBeGreaterThan(sourceTurns(off));
      expect(on).toHaveLength(off.length);
      // Each folded fact is gone as a row and named on its source turn.
      expect(ids(on).filter((id) => factIds.has(id))).toEqual([]);
      for (const row of on.filter((entry) => sourceIds.has(entry.record.id))) {
        const index = sources.findIndex((record) => record.id === row.record.id);
        expect(row.signals?.factSourceFusion).toEqual({ factIds: [facts[index]!.id] });
      }
    });

    it("ON: exact mode and selectionRerank equal OFF; every other composition folds late (no fact beside its present source, ids a subset of OFF)", async () => {
      const s = await store();
      await seeded(s);
      // The arm changes the plain query, so an equal composed result for exact and selectionRerank means a guard held it off.
      expect(ids(await search(s, ON))).not.toEqual(ids(await search(s, {})));
      const compositions: { readonly label: string; readonly retrieval: MemoryRetrievalPolicy; readonly text?: string }[] = [
        { label: "exact", retrieval: { mode: "exact" }, text: "museum" },
        { label: "candidate plan", retrieval: { boundedQueryVariants: "fast" }, text: "When did Ada attend the museum pottery workshop?" },
        { label: "gistBlend", retrieval: { gistBlend: true } },
        { label: "conversationFactValidity", retrieval: { conversationFactValidity: "current" } },
        { label: "supersessionDemotion", retrieval: { supersessionDemotion: true } },
        { label: "preferenceIntent", retrieval: { preferenceIntent: true } },
        { label: "answerFromRecalledEvidence", retrieval: { answerFromRecalledEvidence: true } },
        { label: "selectionRerank", retrieval: { selectionRerank: "deterministic-v1", selectionRerankPool: 50, answerTimeSelection: false } },
        { label: "answerTimeSelection", retrieval: { answerTimeSelection: true } },
        // Quoted text: no conversation-fact preference, so only the recalled-evidence exclusion holds the arm off.
        { label: "answerFromRecalledEvidence, quoted text", retrieval: { answerFromRecalledEvidence: true }, text: '"museum" pottery workshop' },
        { label: "joinCompletion", retrieval: { joinCompletion: true } },
        { label: "lexicalAssociation", retrieval: { lexicalAssociation: true } },
        // The selector reads the caller's object, so an inherited or non-enumerable true must also hold the arm off.
        // Under a strategy plan the scorer's policy is the planner's copy, which holds neither of these.
        { label: "inherited answerTimeSelection", retrieval: Object.assign(Object.create({ answerTimeSelection: true }) as MemoryRetrievalPolicy, { ...BASE_POLICY, strategy: "focused" }) },
        { label: "non-enumerable answerTimeSelection", retrieval: Object.defineProperty({ ...BASE_POLICY, strategy: "focused" }, "answerTimeSelection", { value: true, enumerable: false }) }
      ];
      // Keep the composed policy's own prototype and non-enumerable keys; only add the flag.
      const withFlag = (retrieval: MemoryRetrievalPolicy, flag: boolean): MemoryRetrievalPolicy => {
        const copy = Object.create(Object.getPrototypeOf(retrieval) as object, Object.getOwnPropertyDescriptors({ ...BASE_POLICY })) as MemoryRetrievalPolicy;
        Object.defineProperties(copy, Object.getOwnPropertyDescriptors(retrieval));
        return flag ? Object.assign(copy, ON) : copy;
      };
      const sourceIds = new Set<string>(), factOf = new Map<string, string>();
      for (const row of await search(s, ON, undefined, 50)) {
        const listed = (row.signals?.factSourceFusion as { factIds?: string[] } | undefined)?.factIds ?? [];
        for (const id of listed) { sourceIds.add(row.record.id); factOf.set(id, row.record.id); }
      }
      expect(factOf.size).toBeGreaterThan(0);
      for (const { label, retrieval, text } of compositions) {
        const off = await s.search({ ...query({}, text, 10), retrieval: withFlag(retrieval, false) });
        const on = await s.search({ ...query({}, text, 10), retrieval: withFlag(retrieval, true) });
        if (label === "exact" || label === "selectionRerank") {
          expect(JSON.stringify(on), label).toBe(JSON.stringify(off));
          continue;
        }
        // Folded: no fact row beside its present source outside a dialogue group, and nothing OFF would not return.
        const returned = new Set(ids(on));
        for (const [factId, sourceId] of factOf) {
          const grouped = on.some((row) => row.dialogueGroup?.recordIds.includes(factId) === true);
          if (returned.has(sourceId) && !grouped) expect(returned.has(factId), `${label}: ${factId} beside ${sourceId}`).toBe(false);
        }
        const offWide = new Set(ids(await s.search({ ...query({}, text, 50), retrieval: withFlag(retrieval, false) })));
        for (const id of ids(await s.search({ ...query({}, text, 50), retrieval: withFlag(retrieval, true) }))) expect(offWide.has(id), `${label}: ${id}`).toBe(true);
      }
    });

    it("ON: never surfaces a record OFF admission hides (other workspace, expired, superseded)", async () => {
      const s = await store();
      await seeded(s);
      const other = await s.put(turn("museum pottery workshop in the other workspace", 20, { workspaceId: "other" }));
      const expired = await s.put(turn("museum pottery workshop expired note", 21, { metadata: { expiresAt: "2000-01-01T00:00:00.000Z" } }));
      const old = await s.put(turn("museum pottery workshop old note", 22));
      await s.put(turn("museum pottery workshop new note", 23, { metadata: { supersedes: [old.id] } }));
      const hidden = [other.id, expired.id, old.id];
      const factsOnHidden: string[] = [];
      for (const id of hidden) factsOnHidden.push((await s.put(fact("Ada museum pottery workshop fact about a hidden turn.", [id]))).id);
      const off = await search(s, {}, undefined, 50);
      const on = await search(s, ON, undefined, 50);
      for (const id of hidden) {
        expect(ids(off)).not.toContain(id);
        expect(ids(on)).not.toContain(id);
      }
      // A fact whose only source is hidden is an orphan: it stays as its own row.
      for (const id of factsOnHidden) expect(ids(on)).toContain(id);
      for (const id of ids(on)) expect(ids(off)).toContain(id);
    });

    it("OFF under a strategy plan and through explain: absent, false, 1, null, inherited and enumerable throwing getters", async () => {
      const s = await store();
      await seeded(s);
      for (const strategy of ["auto", "focused"] as const) {
        const planned = { ...BASE_POLICY, strategy };
        const capture = async (retrieval: MemoryRetrievalPolicy) => {
          const q = { ...query(), retrieval };
          return JSON.stringify({ rows: await s.search(q), surfaced: (await explainMemoryRecall(s, q)).surfaced });
        };
        const absent = await capture({ ...planned });
        // The plan keeps an own data true, so each OFF form below differs from ON only through the flag.
        expect(await capture({ ...planned, ...ON }), strategy).not.toBe(absent);
        let invoked = 0;
        const thrower = () => { invoked += 1; throw new Error("factSourceFusion getter must not run"); };
        const forms: Record<string, MemoryRetrievalPolicy> = {
          false: { ...planned, factSourceFusion: false },
          one: { ...planned, factSourceFusion: 1 as unknown as boolean },
          null: { ...planned, factSourceFusion: null as unknown as boolean },
          inherited: Object.assign(Object.create({ factSourceFusion: true }) as MemoryRetrievalPolicy, planned),
          getter: Object.defineProperty({ ...planned }, "factSourceFusion", { enumerable: true, configurable: true, get: thrower }) as MemoryRetrievalPolicy,
          "inherited getter": Object.assign(Object.create(Object.defineProperty({}, "factSourceFusion", { enumerable: true, get: thrower })) as MemoryRetrievalPolicy, planned)
        };
        for (const [label, retrieval] of Object.entries(forms)) expect(await capture(retrieval), `${strategy}: ${label}`).toBe(absent);
        expect(invoked, strategy).toBe(0);
      }
    });

    it("explain and search enable the same arm", async () => {
      const s = await store();
      await seeded(s);
      const retrieval = Object.defineProperty({ ...BASE_POLICY }, "factSourceFusion", { value: true, enumerable: false }) as MemoryRetrievalPolicy;
      const q = { ...query(), retrieval };
      const searched = ids(await s.search(q));
      const explained = (await explainMemoryRecall(s, q)).surfaced.map((entry: { readonly recordId: string }) => entry.recordId);
      expect(explained).toEqual(searched);
      expect(searched).not.toEqual(ids(await search(s, {})));
    });
  });
}
