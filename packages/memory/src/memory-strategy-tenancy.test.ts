import { describe, expect, it } from "vitest";
import {
  MEMORY_RETRIEVAL_STRATEGIES,
  type MemoryRetrievalStrategyRequest
} from "./strategy/index.js";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemoryQuery, MemorySearchResult } from "./types.js";

/**
 * THE NEGATIVE TEST for the retrieval-strategy lane.
 *
 * The lane added five named ranking laws, a classifier that picks between them, deeper graph
 * traversal for one of them, and a coverage re-rank that reorders results. Every one of those is a
 * new way to reach a record — and reaching a record you may not read is the only failure that would
 * matter, because ACL-complete recall from ONE shared index is the axis this project actually wins
 * on. cognee cannot leak across datasets because it physically cannot JOIN across them; we can join,
 * so we have to prove we do not.
 *
 * The corpus is built so a leak would be easy and visible:
 *
 *  - both tenants mention the SAME bridging entity, so a deeper (depth-3) traversal that ignored
 *    scope would join them;
 *  - each secret is a high-entropy token, so any leg that ignored scope would rank it near the top;
 *  - the query names the bridge and NOT the secret, so only a genuine cross-tenant reach could
 *    surface it — a plain keyword match could not;
 *  - the query is phrased as a SET question ("how many ... all ..."), so the aggregate law fires and
 *    the coverage pass runs. A coverage law that widened the pool would show up here.
 *
 * Every strategy is asserted, including the ones a classifier would not have chosen, because a leak
 * reachable only by a caller who PINS a strategy is still a leak.
 */

const BRIDGE = "Vega Cluster";
const TENANT_A_SECRET = "BLUEHERON42";
const TENANT_B_SECRET = "REDFALCON77";

async function seed(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore({ graph: true, lexical: true });
  for (const [workspaceId, secret] of [
    ["tenant-a", TENANT_A_SECRET],
    ["tenant-b", TENANT_B_SECRET]
  ] as const) {
    // Three records per tenant, chained through the bridge so a multi-hop walk has somewhere to go.
    await store.put({
      scope: "workspace",
      workspaceId,
      content: `The ${BRIDGE} runs the nightly reconciliation job for this workspace.`,
      tags: ["infrastructure"],
      importance: 0.5
    });
    await store.put({
      scope: "workspace",
      workspaceId,
      content: `The nightly reconciliation job writes to the ledger named ${secret}.`,
      tags: ["infrastructure", "ledger"],
      importance: 0.5
    });
    await store.put({
      scope: "workspace",
      workspaceId,
      content: `All ledger rotations for ${secret} happen every Monday in March 2026.`,
      tags: ["ledger", "rotation"],
      importance: 0.5
    });
  }
  return store;
}

/**
 * A set question naming the bridge, so the aggregate law fires and coverage runs.
 *
 * `strategy: undefined` is a first-class case here, not an omission: since T2 that is what a normal
 * product recall looks like, and it is now the setting the MOST callers reach. A sweep that only
 * tested named settings would be testing everything except the default.
 */
function query(workspaceId: string, strategy: MemoryRetrievalStrategyRequest | undefined): MemoryQuery {
  return {
    text: `How many different ledgers and rotations are connected to the ${BRIDGE} since March 2026?`,
    scopes: ["workspace"],
    workspaceId,
    retrieval: { mode: "hybrid", ...(strategy !== undefined ? { strategy } : {}) },
    limit: 50
  };
}

/** Every reachable setting of `retrieval.strategy`, including "said nothing" and "switched off". */
const EVERY_SETTING: readonly (MemoryRetrievalStrategyRequest | undefined)[] = [
  ...MEMORY_RETRIEVAL_STRATEGIES,
  "auto",
  "off",
  undefined
];

const leaked = (results: readonly MemorySearchResult[], secret: string): boolean =>
  results.some((result) => result.record.content.includes(secret));

describe("retrieval strategies cannot cross a tenant boundary", () => {
  for (const strategy of EVERY_SETTING) {
    it(`refuses tenant-b's records under strategy ${strategy === undefined ? "(unset — the product default)" : `"${strategy}"`}`, async () => {
      const store = await seed();
      const results = await store.search(query("tenant-a", strategy));

      // The query works: tenant A really can see its own data through this law.
      expect(results.length).toBeGreaterThan(0);
      expect(leaked(results, TENANT_A_SECRET)).toBe(true);

      // And it reaches nothing of tenant B's — not the secret, not the bridging record.
      expect(leaked(results, TENANT_B_SECRET)).toBe(false);
      for (const result of results) {
        expect(result.record.workspaceId).toBe("tenant-a");
      }
    });
  }

  it("returns NOTHING to a tenant with no records, under every strategy", async () => {
    // The complement: a caller in an empty scope must not be handed the other tenants' data by a law
    // that widened the candidate set to find something to rank.
    for (const strategy of EVERY_SETTING) {
      const store = await seed();
      const results = await store.search(query("tenant-c", strategy));
      expect(results).toEqual([]);
    }
  });

  it("admits exactly the same record SET as the PRE-STRATEGY law — strategies rank, they do not filter", async () => {
    // The lane's central governance claim, asserted rather than asserted-in-prose: a strategy is a
    // permutation of the admitted set. If any strategy added or dropped a record, the id sets would
    // differ.
    //
    // The baseline is `strategy: "off"` — the composed law that shipped before any of this existed —
    // NOT the current default. Since T2 the default is itself a selected law, so comparing laws to it
    // would only prove they agree with each other. Anchoring on the pre-strategy law is what makes
    // this a statement about the whole feature, default included.
    const store = await seed();
    const baseline = await store.search(query("tenant-a", "off"));
    const baselineIds = new Set(baseline.map((result) => result.record.id));
    expect(baselineIds.size).toBeGreaterThan(0);

    for (const strategy of EVERY_SETTING) {
      const results = await store.search(query("tenant-a", strategy));
      expect(new Set(results.map((result) => result.record.id))).toStrictEqual(baselineIds);
    }
  });
});

describe("strategy selection is the default, overridable, and self-describing", () => {
  const BASE: Omit<MemoryQuery, "retrieval"> = {
    text: `How many different ledgers are connected to the ${BRIDGE}?`,
    scopes: ["workspace"],
    workspaceId: "tenant-a",
    limit: 50
  };

  it("gives a caller who says NOTHING about strategy exactly what `auto` gives", async () => {
    // T2. This is the whole point of the default flip: `--strategy auto` measured strictly better on
    // every benchmark and no shipping caller set the field, so every one of those gains was
    // unreachable. Byte-identity with the explicit `auto` arm is what makes "the default arm's
    // numbers are the auto row" a fact about the code rather than an inference.
    const store = await seed();
    const implicit = await store.search({ ...BASE, retrieval: { mode: "hybrid" } });
    const explicit = await store.search({ ...BASE, retrieval: { mode: "hybrid", strategy: "auto" } });
    expect(JSON.stringify(implicit)).toBe(JSON.stringify(explicit));
    expect(implicit.length).toBeGreaterThan(0);
    // And it is genuinely SELECTED, not silently the old law wearing a name.
    expect(implicit.every((result) => result.strategy?.selection === "auto")).toBe(true);
  });

  it("`off` restores the pre-strategy law AND the pre-strategy result shape", async () => {
    // The escape hatch, asserted on both halves. The RANKING must be the composed law's — proved by
    // comparing against `focused`, whose override set is empty by definition, so a `focused` plan
    // scores with exactly the pre-strategy policy. The SHAPE must be the old one too: no strategy
    // stamp. If `off` merely aliased `focused`, every result would carry a stamp and a caller
    // replaying an archived run would get a different object back than the one they archived.
    const store = await seed();
    const off = await store.search({ ...BASE, retrieval: { mode: "hybrid", strategy: "off" } });
    const focused = await store.search({ ...BASE, retrieval: { mode: "hybrid", strategy: "focused" } });

    expect(off.length).toBeGreaterThan(0);
    expect(off.map((result) => [result.record.id, result.score])).toStrictEqual(
      focused.map((result) => [result.record.id, result.score])
    );
    expect(off.every((result) => result.strategy === undefined)).toBe(true);
    expect(focused.every((result) => result.strategy?.strategy === "focused")).toBe(true);
  });

  it("the default is a CHOICE, not an alias — it scores by a different law than the pre-strategy one", async () => {
    // A default that resolved to `focused` on every query would be a rename, not a fix. This query is
    // unambiguously set-shaped, so the classifier picks `aggregate`: recency and importance are
    // flattened, the keyword and entity terms are raised, and the coverage re-rank runs.
    //
    // The assertion is on SCORES, not on order. On a three-record corpus the two laws can agree on the
    // permutation while disagreeing about every score, and asserting order here would be asserting a
    // property of this fixture rather than of the law. The order effect is pinned where it is real and
    // material — `harness-os-memory-eval-harness.test.ts`, graph-join recall_all@10 0.0000 → 0.5000.
    const store = await seed();
    const off = await store.search({ ...BASE, retrieval: { mode: "hybrid", strategy: "off" } });
    const byDefault = await store.search({ ...BASE, retrieval: { mode: "hybrid" } });

    expect(byDefault[0]?.strategy?.strategy).toBe("aggregate");
    expect(byDefault.length).toBe(off.length);
    expect(byDefault.map((result) => result.score)).not.toStrictEqual(off.map((result) => result.score));
    expect(byDefault.some((result) => result.strategy?.matched.includes("aggregate:how many"))).toBe(true);
  });

  it("names the law and the words that chose it on every result", async () => {
    const store = await seed();
    // This query deliberately carries BOTH aggregate cues ("how many", "different") and temporal ones
    // ("since", "March", "2026"), because the leak corpus needs both. The classifier weighs them and
    // picks temporal; the assertion is that whatever it picks is reported consistently and is
    // justified by cues that actually appear, NOT that a particular law wins a mixed query.
    const results = await store.search(query("tenant-a", "auto"));
    expect(results.length).toBeGreaterThan(0);
    const chosen = results[0]?.strategy?.strategy;
    expect(chosen).toBeDefined();
    for (const result of results) {
      expect(result.strategy?.strategy).toBe(chosen);
      expect(result.strategy?.selection).toBe("auto");
      expect(result.strategy?.why).toContain(`strategy "${chosen}"`);
      expect(result.strategy?.matched.some((cue) => cue.startsWith(`${chosen}:`))).toBe(true);
    }
  });

  it("picks the aggregate law for an unambiguously set-shaped question", async () => {
    const store = await seed();
    const results = await store.search({
      text: "How many ledger rotations are there?",
      scopes: ["workspace"],
      workspaceId: "tenant-a",
      retrieval: { mode: "hybrid", strategy: "auto" },
      limit: 50
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.strategy?.strategy).toBe("aggregate");
    expect(results[0]?.strategy?.matched).toContain("aggregate:how many");
  });

  it("reports a pinned law as pinned, even when the classifier disagrees", async () => {
    const store = await seed();
    const results = await store.search(query("tenant-a", "temporal"));
    expect(results[0]?.strategy?.strategy).toBe("temporal");
    expect(results[0]?.strategy?.selection).toBe("pinned");
    expect(results[0]?.strategy?.why).toContain("auto would have chosen");
  });

  it("names the law even when scoring diagnostics are switched off", async () => {
    // The reason the stamp is a first-class field rather than a `signals` entry: `signals` is gated
    // behind includeDiagnostics for the keyword law, and an explanation that vanishes when
    // diagnostics are off is a debug aid, not an explanation.
    //
    // Measured while writing this: with the graph leg on, `signals` is NOT actually empty under
    // includeDiagnostics:false, because the association leg merges its own diagnostics in regardless.
    // That is pre-existing behaviour of the graph leg and out of this lane's scope; it is recorded
    // here rather than asserted, so the next reader does not mistake it for a guarantee.
    // The base keyword law ON ITS OWN: the additive legs are exactly what merge diagnostics back in,
    // so every one of them has to be named off for this property to mean anything. `lexical: null` is
    // required since `DEFAULT_MEMORY_LEXICAL_LEG` — a bare store now carries the BM25 leg, whose
    // signals merge in regardless of `includeDiagnostics`, exactly as the graph leg's do. That the
    // additive legs ignore `includeDiagnostics` is a PRE-EXISTING property of all three legs and is
    // still recorded here rather than asserted; it is now reachable from the default path, which makes
    // it worth fixing in a lane that can move all three together.
    const store = new InMemoryMemoryStore({ lexical: null });
    await store.put({
      scope: "workspace",
      workspaceId: "tenant-a",
      content: `The ledgers connected to the ${BRIDGE} are rotated weekly.`,
      tags: ["ledger"],
      importance: 0.5
    });
    const results = await store.search({
      text: `How many ledgers are connected to the ${BRIDGE}?`,
      scopes: ["workspace"],
      workspaceId: "tenant-a",
      retrieval: { mode: "keyword", strategy: "auto", includeDiagnostics: false },
      limit: 10
    });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.signals).toBeUndefined();
    expect(results[0]?.strategy?.strategy).toBe("aggregate");
  });
});
