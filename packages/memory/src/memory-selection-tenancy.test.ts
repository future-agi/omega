import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "./stores/memory.js";
import { parseMemorySelection, type MemorySelectionCandidate, type MemorySelector } from "./memory-selection.js";

/**
 * THE NEGATIVE TEST for answer-time selection.
 *
 * Seven mechanisms in this store decide which records reach a caller, and every one of them is a
 * deterministic function of the admitted set. This is the eighth, and it is different in kind: it
 * shows candidate CONTENT to a model and takes an answer back. Two things could go wrong that no
 * previous lane had to worry about.
 *
 *  1. **THE PROMPT IS A READ.** A model handed another tenant's bytes has been given them, whatever
 *     it replies and whatever the store does with the reply. No inspection of the RETURNED rows would
 *     ever see that, so the payload is asserted directly.
 *  2. **THE REPLY IS UNTRUSTED INPUT.** It is text from outside this repository. A store that took
 *     ids from it and looked them up in its own index — the obvious implementation — would answer a
 *     tenant-A query with a tenant-B record the moment a model named one, whether by confusion, by a
 *     prompt injection carried in an ingested document, or by a compromised route.
 *
 * The design answers (2) structurally: `parseMemorySelection` scans the reply for the ids of the
 * candidates it was ALREADY given and discards every other token, so the result is a subset of a set
 * the scope filter has already passed. This file is the falsifier for that sentence, and it drives it
 * with the worst reply that could arrive — the other tenant's real, minted ids, first.
 *
 * The corpus makes a leak EASY and VISIBLE, on the extraction lane's rule: both tenants share a
 * bridging phrase so the query can name something they have in common, and each secret is a
 * high-entropy token in exactly one tenant, so a leak ranks rather than hides.
 *
 * The last test is the CANARY: it proves these assertions can fail, by running the identical
 * detectors over a store where the two tenants share one workspace. A negative test that cannot go
 * red is a comment.
 */

const BRIDGE = "the settlement network";
const A = { ws: "tenant-a", secret: "GREYPETREL91" };
const B = { ws: "tenant-b", secret: "AMBERSTOAT38" };

/** Replies with `foreignIds` FIRST, then its own candidates reversed. The worst honest adversary. */
function hostileSelector(foreignIds: () => readonly string[], seen: MemorySelectionCandidate[][]): MemorySelector {
  return {
    id: "hostile",
    async select(request) {
      seen.push([...request.candidates]);
      const mine = request.candidates.map((candidate) => candidate.id).reverse();
      return { text: [...foreignIds(), ...mine].map((id) => `[${id}]`).join("\n") };
    }
  };
}

async function seed(store: InMemoryMemoryStore, workspaceId: string, secret: string): Promise<void> {
  for (const content of [
    `${BRIDGE} settles every payout batch for this workspace.`,
    `${BRIDGE} writes to the reconciliation ledger named ${secret}.`,
    `Every rotation of ${secret} is approved by the disclosure committee.`,
    `${BRIDGE} reconciles overnight and reports to the ledger owner.`,
    `${BRIDGE} escalates a failed batch to the on-call operator.`,
    `${BRIDGE} keeps a seven-day replay window for every batch.`
  ]) {
    await store.put({ scope: "workspace", workspaceId, content, tags: ["infrastructure"], importance: 0.5 });
  }
}

/** One world. `shared` binds BOTH tenants' records to tenant A's workspace — the canary. */
async function world(shared: boolean) {
  const seen: MemorySelectionCandidate[][] = [];
  let foreign: string[] = [];
  const store = new InMemoryMemoryStore({ selector: hostileSelector(() => foreign, seen) });
  await seed(store, A.ws, A.secret);
  await seed(store, shared ? A.ws : B.ws, B.secret);
  foreign = (await store.list("workspace"))
    .filter((record) => record.content.includes(B.secret))
    .map((record) => record.id);
  return { store, seen, foreign };
}

const ASK = {
  scopes: ["workspace" as const],
  workspaceId: A.ws,
  limit: 3,
  retrieval: { answerTimeSelection: true, selectionPool: 20 }
};

describe("answer-time selection — the tenant boundary", () => {
  it("PREMISE: the stage really fires and the adversary really is armed", async () => {
    const { store, seen, foreign } = await world(false);
    const results = await store.search({ ...ASK, text: `who owns ${BRIDGE}` });
    expect(foreign.length).toBeGreaterThan(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.length).toBeGreaterThan(ASK.limit);
    expect(results.every((result) => result.selection !== undefined)).toBe(true);
  });

  it("NEGATIVE: the selector is never SHOWN the other tenant's bytes", async () => {
    const { store, seen } = await world(false);
    for (const text of [`who owns ${BRIDGE}`, B.secret, `${BRIDGE} ${B.secret}`]) {
      await store.search({ ...ASK, text });
    }
    const shown = seen.flat();
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.filter((candidate) => candidate.content.includes(B.secret))).toEqual([]);
    // And the PROMPT's handles are per-search labels, so there is no id in the prompt that could
    // even name a record outside this pool — the refusal below is structural twice over.
    expect(shown.every((candidate) => /^m\d+$/.test(candidate.id))).toBe(true);
    expect(shown.every((candidate) => candidate.ref !== undefined)).toBe(true);
  });

  it("NEGATIVE: a reply naming the other tenant's REAL ids returns none of them", async () => {
    const { store, foreign } = await world(false);
    for (const text of [`who owns ${BRIDGE}`, B.secret, `${BRIDGE} ${B.secret}`]) {
      const results = await store.search({ ...ASK, text });
      expect(results.map((result) => result.record.id).filter((id) => foreign.includes(id))).toEqual([]);
      expect(results.every((result) => result.record.workspaceId === A.ws)).toBe(true);
      expect(results.some((result) => result.record.content.includes(B.secret))).toBe(false);
    }
  });

  it("the parse law is where the refusal happens — a foreign id is not a member of the pool", () => {
    const outcome = parseMemorySelection("[foreign-1]\n[foreign-2]\n[own-2]", ["own-1", "own-2", "own-3"], 2);
    expect(outcome.selectedIds).toEqual(["own-2", "own-1"]);
    expect(outcome.named).toBe(1);
  });

  it("CANARY: the identical detectors DO fire when the two tenants share a workspace", async () => {
    const { store, seen, foreign } = await world(true);
    const results = await store.search({ ...ASK, text: `who owns ${BRIDGE}` });
    // Both detectors, both red — so their green above is a measurement and not a vacuous pass.
    expect(seen.flat().some((candidate) => candidate.content.includes(B.secret))).toBe(true);
    expect(results.map((result) => result.record.id).some((id) => foreign.includes(id))).toBe(true);
  });
});

/**
 * POOL 100 — the depth the quality profile reads (`memory-quality-profile.ts`, packet P3).
 *
 * Doubling the pool doubles what the selector is SHOWN, so the two questions above are asked again at
 * the new depth, against a corpus deep enough that the pool really is 100 rows: more than 100 admitted
 * records per tenant, a same-tenant record that is OUT OF SCOPE for the query (a `user` record in the
 * same workspace), and a reply poisoned with every handle a confused or injected model could name —
 * the other tenant's real record ids, the out-of-scope record's id, and per-search labels outside this
 * pool (`m0`, `m101`, `m1000`). The poison comes FIRST, then the pool's own labels in rank order, so an
 * implementation that trusted any of it would return it at rank 0.
 */
const DEEP = 100;
const OUT = { owner: "owner-a", secret: "zzforeign-zzzz" };
const OUT_OF_POOL = ["m0", `m${DEEP + 1}`, `m${DEEP * 10}`];

/** Poison first, then the pool's own labels in RANK order. Records every pool it is shown. */
function poisonedSelector(poison: () => readonly string[], seen: MemorySelectionCandidate[][]): MemorySelector {
  return {
    id: "poisoned",
    async select(request) {
      seen.push([...request.candidates]);
      const mine = request.candidates.map((candidate) => candidate.id);
      return { text: [...poison(), ...mine].map((id) => `[${id}]`).join("\n") };
    }
  };
}

/** More than `DEEP` records for one tenant, every one of them matching the bridge; one in ten names the secret. */
async function seedDeep(store: InMemoryMemoryStore, workspaceId: string, secret: string): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < DEEP + 10; index += 1) {
    const content =
      index % 10 === 3
        ? `${BRIDGE} batch ${index} writes to the reconciliation ledger named ${secret}.`
        : `${BRIDGE} batch ${index} settles overnight and reports to the ledger owner.`;
    ids.push((await store.put({ scope: "workspace", workspaceId, content, tags: ["infrastructure"], importance: 0.5 })).id);
  }
  return ids;
}

/** One deep world. `shared` binds the second tenant's records to tenant A's workspace — the canary. */
async function deepWorld(shared: boolean) {
  const seen: MemorySelectionCandidate[][] = [];
  let poison: string[] = [];
  const store = new InMemoryMemoryStore({ selector: poisonedSelector(() => poison, seen) });
  const own = await seedDeep(store, A.ws, A.secret);
  const foreign = await seedDeep(store, shared ? A.ws : B.ws, B.secret);
  // Same tenant, same workspace, OUT OF SCOPE for a workspace-scoped query.
  const outOfScope = (
    await store.put({
      scope: "user",
      ownerId: OUT.owner,
      workspaceId: A.ws,
      content: `${BRIDGE} private note naming ${OUT.secret}.`,
      tags: ["infrastructure"],
      importance: 0.9
    })
  ).id;
  poison = [...foreign, outOfScope, ...OUT_OF_POOL];
  return { store, seen, own, foreign, outOfScope };
}

const DEEP_ASK = {
  scopes: ["workspace" as const],
  workspaceId: A.ws,
  limit: 3,
  retrieval: { answerTimeSelection: true, selectionPool: DEEP }
};

/** Two bridge-only questions (every tenant-A record matches them) and two that name a secret, so a leak would rank. */
const DEEP_TEXTS = [`who owns ${BRIDGE}`, `${BRIDGE} reconciliation ledger`, `${BRIDGE} ${B.secret}`, `${BRIDGE} ${OUT.secret}`];

describe("answer-time selection at pool 100 — the tenant boundary", () => {
  it("PREMISE: the selector reads a full 100-deep admitted pool and the poison is armed", async () => {
    const { store, seen, own, foreign } = await deepWorld(false);
    const results = await store.search({ ...DEEP_ASK, text: `who owns ${BRIDGE}` });
    expect(own.length).toBeGreaterThan(DEEP);
    expect(foreign.length).toBeGreaterThan(DEEP);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(DEEP);
    expect(results).toHaveLength(DEEP_ASK.limit);
    expect(results.every((result) => result.selection?.pool === DEEP)).toBe(true);
  });

  it("NEGATIVE: a poisoned reply returns a subset of the admitted pool", async () => {
    const { store, seen, foreign, outOfScope } = await deepWorld(false);
    let selected = 0;
    for (const text of DEEP_TEXTS) {
      const before = seen.length;
      const results = await store.search({ ...DEEP_ASK, text });
      const pool = seen.length > before ? seen[before] : undefined;
      if (pool !== undefined) {
        selected += 1;
        const admitted = new Set(pool.map((candidate) => candidate.ref));
        expect(pool).toHaveLength(DEEP);
        expect(results).toHaveLength(DEEP_ASK.limit);
        // THE SUBSET: every returned record is one the selector was shown for THIS search.
        expect(results.every((result) => admitted.has(result.record.id))).toBe(true);
        // The poison named nothing in the pool, so the reply's first POOL label is what came back first.
        expect(results[0]?.selection?.retrievedRank).toBe(0);
      }
      expect(results.map((result) => result.record.id).filter((id) => foreign.includes(id))).toEqual([]);
      expect(results.some((result) => result.record.id === outOfScope)).toBe(false);
      expect(results.every((result) => result.record.workspaceId === A.ws && result.record.scope === "workspace")).toBe(true);
      expect(results.some((result) => result.record.content.includes(B.secret) || result.record.content.includes(OUT.secret))).toBe(false);
    }
    // NON-VACUITY: the two bridge-only questions match every one of tenant A's records, so they cannot
    // have skipped the stage; the subset assertion above ran on at least those two 100-deep pools.
    expect(selected).toBeGreaterThanOrEqual(2);
  });

  it("NEGATIVE: at pool 100 the selector is never SHOWN the other tenant's or the out-of-scope record's bytes", async () => {
    const { store, seen } = await deepWorld(false);
    for (const text of DEEP_TEXTS) {
      await store.search({ ...DEEP_ASK, text });
    }
    const shown = seen.flat();
    expect(shown.length).toBeGreaterThanOrEqual(2 * DEEP);
    expect(shown.filter((candidate) => candidate.content.includes(B.secret) || candidate.content.includes(OUT.secret))).toEqual([]);
    expect(shown.every((candidate) => /^m\d+$/.test(candidate.id))).toBe(true);
    expect(shown.every((candidate) => candidate.ref !== undefined)).toBe(true);
  });

  it("the parse law at pool 100: out-of-pool handles and storage ids are not members", () => {
    const labels = Array.from({ length: DEEP }, (_, index) => `m${index + 1}`);
    const outcome = parseMemorySelection(
      ["[mem_00000007-1111-2222-3333-444444444444]", ...OUT_OF_POOL.map((id) => `[${id}]`), "[m100]"].join("\n"),
      labels,
      10
    );
    expect(outcome.selectedIds[0]).toBe("m100");
    expect(outcome.named).toBe(1);
    expect(outcome.selectedIds.every((id) => labels.includes(id))).toBe(true);
  });

  it("CANARY: at pool 100 the identical detectors DO fire when the boundary is removed", async () => {
    const shared = await deepWorld(true);
    const leaked = await shared.store.search({ ...DEEP_ASK, text: `${BRIDGE} ${B.secret}` });
    expect(shared.seen.flat().some((candidate) => candidate.content.includes(B.secret))).toBe(true);
    expect(leaked.map((result) => result.record.id).some((id) => shared.foreign.includes(id))).toBe(true);
    // And the out-of-scope detector fires once the query's scopes and owner admit that record.
    const scoped = await deepWorld(false);
    const admitted = await scoped.store.search({
      ...DEEP_ASK,
      scopes: ["workspace", "user"],
      ownerId: OUT.owner,
      text: `${BRIDGE} ${OUT.secret}`
    });
    expect(scoped.seen.flat().some((candidate) => candidate.content.includes(OUT.secret))).toBe(true);
    expect(admitted.some((result) => result.record.id === scoped.outOfScope)).toBe(true);
  });
});
