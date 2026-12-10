import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, assembleContextPack, type AgentSpec, type MemoryQuery, type MemoryRecord, type MemorySearchResult } from "./index.js";

// Synthetic fixture: a scripted store returns ranked rows per agent, and recap rows only when the
// query carries sessionSummaries: true (the store at K has no recap rows, so it returns ranked rows only).
const recap = "What did we talk about?";
const sessionId = "today";
const userId = "pat";
const stamp = "2026-02-01T00:00:00.000Z";

type Lane = { readonly ranked: readonly string[]; readonly recaps: readonly string[] };
type Script = Readonly<Record<string, Lane>>;

const record = (id: string, agentId: string): MemoryRecord => ({
  id, scope: "session", kind: "episodic", agentId, sessionId, ownerId: userId,
  content: `Ledger entry ${id} filed.`, tags: [], importance: 0.5, createdAt: stamp, updatedAt: stamp
});

class ScriptedStore extends InMemoryMemoryStore {
  readonly queries: MemoryQuery[] = [];
  constructor(private readonly script: Script, private readonly recapsOn = true) { super(); }
  override async search(query: MemoryQuery): Promise<MemorySearchResult[]> {
    this.queries.push(query);
    const agentId = query.agentId ?? "";
    const lane = this.script[agentId] ?? { ranked: [], recaps: [] };
    const recaps = this.recapsOn && query.retrieval?.sessionSummaries === true ? lane.recaps : [];
    return [
      ...lane.ranked.map((id, rank) => ({ record: record(id, agentId), score: 1 - rank / 1000, reason: "keyword match" })),
      ...recaps.map((id) => ({ record: record(id, agentId), score: 0, reason: "session-summary" }))
    ];
  }
}

const back: AgentSpec = { id: "back", name: "Back", instructions: "Use citations.", model: "echo",
  memory: { enabled: true, scopes: ["session"], contextBudget: 12_000 } };

function assemble(memory: InMemoryMemoryStore, handoffFrom: readonly string[], options?: { maxEntries?: number; tokenBudget?: number }) {
  return assembleContextPack({ memory, agent: back,
    input: { input: recap, userId, metadata: { handoffFrom: [...handoffFrom] } },
    context: { runId: "run", traceId: "trace", sessionId, agent: back },
    ...(options === undefined ? {} : { options }) });
}

const ids = async (pack: Promise<{ entries: ReadonlyArray<{ record: { id: string } }> }>) => (await pack).entries.map(({ record }) => record.id);
const notes = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);

describe("round 3b item 1: a handoff duplicate id", () => {
  it("replaces the main search's recap copy with the upstream ranked copy, so the cap keeps turn X as K does", async () => {
    // Main returns X as a recap row; upstream returns X ranked among 99 notes. The pick is 99 (pool 100).
    const memory = new ScriptedStore({ back: { ranked: [], recaps: ["X"] }, front: { ranked: ["X", ...notes("n", 99)], recaps: [] } });
    const kept = await ids(assemble(memory, ["front"]));
    expect(memory.queries.map((query) => query.agentId)).toEqual(["back", "front"]);
    expect(kept).toContain("X");
    expect(kept).toHaveLength(100);
    expect(new Set(kept).size).toBe(kept.length);
  });
});

describe("round 3b item 2: ranked rows before recap rows", () => {
  it("maxEntries 3 keeps all 3 upstream notes as K does: no main recap displaces a ranked row", async () => {
    const memory = new ScriptedStore({ back: { ranked: [], recaps: ["R"] }, front: { ranked: ["A", "B", "C"], recaps: [] } });
    expect(await ids(assemble(memory, ["front"], { maxEntries: 3 }))).toEqual(["A", "B", "C"]);
    // A spare slot still takes the recap, after the ranked rows.
    expect(await ids(assemble(memory, ["front"], { maxEntries: 4 }))).toEqual(["A", "B", "C", "R"]);
  });

  it("a topK cut without a known budget keeps the upstream notes ahead of the main recaps, as K does", async () => {
    const agent: AgentSpec = { ...back, memory: { enabled: true, scopes: ["session"], topK: 3 } };
    const memory = new ScriptedStore({ back: { ranked: ["M"], recaps: ["R1", "R2"] }, front: { ranked: ["A", "B"], recaps: [] } });
    const pack = await assembleContextPack({ memory, agent,
      input: { input: recap, userId, metadata: { handoffFrom: ["front"] } },
      context: { runId: "run", traceId: "trace", sessionId, agent } });
    expect(pack.entries.map(({ record }) => record.id)).toEqual(["M", "A", "B"]);
  });
});

// Item 3: a seeded property test over random merge/cap inputs. K's kept ids come from the same scripted rows with the
// recap rows withheld: the store at K returns no recap row, and the assembly with no recap row is the opt-out path
// (proven byte-identical to K). Ranked and recap sets share ids across the main and upstream searches.
const PROPERTY_SEED = 0x3b2611;
const PROPERTY_CASES = 2400;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type PropertyCase = {
  readonly script: Script; readonly handoffFrom: readonly string[]; readonly carried: readonly string[];
  readonly variant: "default-budget" | "pool-budget" | "no-budget";
  readonly budget: number; readonly selectionPool: number; readonly topK: number; readonly maxEntries: number | undefined;
};

function propertyCase(next: () => number): PropertyCase {
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pool = Array.from({ length: int(3, 14) }, (_, index) => `i${index}`);
  const shuffled = (ids: readonly string[]) => [...ids].map((id) => ({ id, key: next() })).sort((a, b) => a.key - b.key).map(({ id }) => id);
  const lane = (): Lane => {
    const picked = shuffled(pool).filter(() => next() < 0.45);
    const split = int(0, picked.length);
    return { ranked: picked.slice(0, split), recaps: picked.slice(split) };
  };
  const upstreams = shuffled(["front", "mid"]).slice(0, int(1, 2));
  const variant = (["default-budget", "pool-budget", "no-budget"] as const)[int(0, 2)]!;
  return {
    script: Object.fromEntries([["back", lane()], ...upstreams.map((agentId) => [agentId, lane()] as const)]),
    handoffFrom: upstreams, carried: pool.filter(() => next() < 0.08), variant,
    budget: int(20, 400), selectionPool: int(1, pool.length + 2), topK: int(1, pool.length + 2),
    maxEntries: next() < 0.5 ? undefined : int(1, pool.length + 2)
  };
}

async function runCase(spec: PropertyCase, recapsOn: boolean): Promise<string[]> {
  const memory: AgentSpec["memory"] = spec.variant === "default-budget"
    ? { enabled: true, scopes: ["session"], contextBudget: spec.budget }
    : spec.variant === "pool-budget"
      ? { enabled: true, scopes: ["session"], contextBudget: spec.budget,
          retrieval: { mode: "keyword", selectionPool: spec.selectionPool, budgetFirstRecall: true, answerFromRecalledEvidence: true, sessionSummaries: true } }
      : { enabled: true, scopes: ["session"], topK: spec.topK };
  const agent: AgentSpec = { ...back, memory };
  const pack = await assembleContextPack({ memory: new ScriptedStore(spec.script, recapsOn), agent,
    input: { input: recap, userId, metadata: { handoffFrom: [...spec.handoffFrom] },
      history: spec.carried.map((id) => ({ role: "user" as const, content: `Earlier: ${record(id, "back").content}` })) },
    context: { runId: "run", traceId: "trace", sessionId, agent },
    ...(spec.maxEntries === undefined ? {} : { options: { maxEntries: spec.maxEntries } }) });
  return pack.entries.map(({ record: { id } }) => id);
}

/** The merge's recap order, modelled: main rows, then each upstream lane; a ranked copy replaces a held recap copy. */
function modelMerge(spec: PropertyCase): { ranked: string[]; recaps: string[] } {
  const carried = new Set(spec.carried);
  const rows: Array<{ id: string; recap: boolean }> = [
    ...spec.script.back!.ranked.map((id) => ({ id, recap: false })), ...spec.script.back!.recaps.map((id) => ({ id, recap: true }))];
  for (const agentId of spec.handoffFrom) {
    const lane = spec.script[agentId]!;
    for (const row of [...lane.ranked.map((id) => ({ id, recap: false })), ...lane.recaps.map((id) => ({ id, recap: true }))]) {
      const held = rows.findIndex(({ id }) => id === row.id);
      if (carried.has(row.id) || (held >= 0 && (row.recap || !rows[held]!.recap))) continue;
      if (held >= 0) rows.splice(held, 1);
      rows.push(row);
    }
  }
  return { ranked: rows.filter(({ recap }) => !recap).map(({ id }) => id), recaps: rows.filter(({ recap }) => recap).map(({ id }) => id) };
}

describe("round 3b item 3: property test over random merge/cap inputs", () => {
  it(`seed ${PROPERTY_SEED}, ${PROPERTY_CASES} cases: K's ids kept, ranked before recaps, no duplicate, recaps within the pick`, async () => {
    const next = mulberry32(PROPERTY_SEED);
    const tally = { cases: 0, withRecaps: 0, recapsCut: 0, sharedIds: 0 };
    for (let index = 0; index < PROPERTY_CASES; index += 1) {
      const spec = propertyCase(next);
      const label = `case ${index}: ${JSON.stringify(spec)}`;
      const atK = await runCase(spec, false);
      const head = await runCase(spec, true);
      const model = modelMerge(spec);
      const rankedIds = new Set(model.ranked);
      const recapsOut = head.filter((id) => !rankedIds.has(id));
      // (a) no id K keeps is lost: the ranked prefix of the head pack is K's pack.
      expect(head.slice(0, atK.length), label).toEqual(atK);
      // (b) every ranked row precedes every recap row.
      expect(head.slice(atK.length).every((id) => !rankedIds.has(id)), label).toBe(true);
      // (c) no duplicate ids.
      expect(new Set(head).size, label).toBe(head.length);
      // (d) the recaps are the merge's first recap rows, at most the room the budget-first pick leaves.
      const room = spec.variant === "no-budget" ? Number.POSITIVE_INFINITY
        : Math.max(0, Math.max(1, (spec.variant === "pool-budget" ? spec.selectionPool : 100) - 1) - model.ranked.length);
      expect(recapsOut, label).toEqual(model.recaps.slice(0, recapsOut.length));
      expect(recapsOut.length, label).toBeLessThanOrEqual(room);
      tally.cases += 1;
      if (recapsOut.length > 0) tally.withRecaps += 1;
      if (model.recaps.length > room) tally.recapsCut += 1;
      const lanes = Object.values(spec.script);
      if (lanes.some((lane, at) => lanes.some((other, to) => to !== at && [...lane.ranked, ...lane.recaps].some((id) => [...other.ranked, ...other.recaps].includes(id))))) tally.sharedIds += 1;
    }
    expect(tally.cases).toBe(PROPERTY_CASES);
    // The generator reaches the interesting regions: recaps served, recaps cut by the pick, ids shared across searches.
    expect(tally.withRecaps).toBeGreaterThan(PROPERTY_CASES / 10);
    expect(tally.recapsCut).toBeGreaterThan(PROPERTY_CASES / 20);
    expect(tally.sharedIds).toBeGreaterThan(PROPERTY_CASES / 2);
  }, 300_000);
});

describe("round 3b item 5: P3s", () => {
  const poolAgent = (retrieval: object): AgentSpec => ({ ...back, memory: { enabled: true, scopes: ["session"], contextBudget: 12_000, retrieval: retrieval as NonNullable<NonNullable<AgentSpec["memory"]>["retrieval"]> } });
  const pooled = (selectionPool: PropertyDescriptor) => Object.defineProperty(
    { mode: "keyword", budgetFirstRecall: true, answerFromRecalledEvidence: true, sessionSummaries: true }, "selectionPool", selectionPool);
  const run = (agent: AgentSpec, memory: InMemoryMemoryStore) => ids(assembleContextPack({ memory, agent,
    input: { input: recap, userId, metadata: { handoffFrom: ["front"] } }, context: { runId: "run", traceId: "trace", sessionId, agent } }));
  const lanes = { back: { ranked: ["M"], recaps: ["R1", "R2", "R3"] }, front: { ranked: ["A"], recaps: [] } };

  it("an enumerable data selectionPool sets the recap room, as the bound path reads it", async () => {
    expect(await run(poolAgent(pooled({ value: 3, enumerable: true })), new ScriptedStore(lanes))).toEqual(["M", "A"]);
    expect(await run(poolAgent(pooled({ value: 4, enumerable: true })), new ScriptedStore(lanes))).toEqual(["M", "A", "R1"]);
  });

  it("a non-enumerable selectionPool gets the default pick, as the bound path's copy drops the key", async () => {
    expect(await run(poolAgent(pooled({ value: 3, enumerable: false })), new ScriptedStore(lanes))).toEqual(["M", "A", "R1", "R2", "R3"]);
  });

  it("an accessor selectionPool is not called by the recap cap and gets the default pick", async () => {
    let reads = 0;
    const agent = poolAgent(pooled({ enumerable: true, get() { reads += 1; throw new Error("selectionPool getter"); } }));
    const before = reads;
    expect(await run(agent, new ScriptedStore(lanes))).toEqual(["M", "A", "R1", "R2", "R3"]);
    expect(reads - before).toBe(0);
  });

  it("the recap scan does not call a getter on a custom port's row", async () => {
    let reads = 0;
    class GetterRowStore extends ScriptedStore {
      override async search(query: MemoryQuery): Promise<MemorySearchResult[]> {
        return (await super.search(query)).map((row) => Object.defineProperty({ record: row.record, score: row.score }, "reason",
          { enumerable: true, get() { reads += 1; return row.reason; } }) as MemorySearchResult);
      }
    }
    const agent: AgentSpec = { ...back, memory: { enabled: true, scopes: ["session"], topK: 3 } };
    const pack = await assembleContextPack({ memory: new GetterRowStore({ back: { ranked: ["M"], recaps: ["R1"] }, front: { ranked: ["M", "A"], recaps: [] } }), agent,
      input: { input: recap, userId, metadata: { handoffFrom: ["front"] } }, context: { runId: "run", traceId: "trace", sessionId, agent } });
    // A getter row counts as ranked: kept in the store's order, as K keeps it.
    expect(pack.entries.map(({ record }) => record.id)).toEqual(["M", "R1", "A"]);
    // The pack builder reads each packed row's reason once, as K does (2 reads for its 2 entries); the recap scan adds none.
    expect(reads).toBe(pack.entries.length);
    // Budget-first: the pack refuses accessor rows, as at K, and the recap scan before it calls no getter.
    reads = 0;
    const budgetAgent: AgentSpec = { ...back, memory: { enabled: true, scopes: ["session"], contextBudget: 12_000 } };
    await expect(assembleContextPack({ memory: new GetterRowStore({ back: { ranked: ["M"], recaps: ["R1"] }, front: { ranked: ["A"], recaps: [] } }), agent: budgetAgent,
      input: { input: recap, userId, metadata: { handoffFrom: ["front"] } }, context: { runId: "run", traceId: "trace", sessionId, agent: budgetAgent } }))
      .rejects.toThrow("plain data");
    expect(reads).toBe(0);
  });
});
